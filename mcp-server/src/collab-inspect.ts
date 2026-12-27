import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isStrictlyInsidePath, normalizeContainmentPath, SENSITIVE_PLAN_NAME } from "./plan-grants.ts";

export type CollabInspectMode = "status" | "diff" | "read";
export type CollabWorktreeStatus = "available" | "applied_retained" | "removed" | "pruned" | "missing" | "shared";

export interface PeerInspectionTarget {
  pinnedRoot: string;
  canonicalRepoRoot: string | null;
  repoSubdirPrefix: string;
  baseCommit: string | null;
  worktreeStatus: CollabWorktreeStatus;
  ownedPaths: string[];
}

export interface InspectPeerRequest {
  mode: CollabInspectMode;
  path?: string;
  paths?: string[];
  startLine?: number;
  maxLines?: number;
  cursor?: string;
  maxChars?: number;
  redact: (text: string) => string;
  signal?: AbortSignal;
}

export interface InspectPeerResult {
  ok: boolean;
  error_code?:
    | "peer_worktree_unavailable"
    | "unsafe_git_config"
    | "invalid_path"
    | "sensitive_path_blocked"
    | "file_not_found"
    | "binary_file"
    | "not_a_git_repo"
    | "inspect_failed";
  error?: string;
  mode: CollabInspectMode;
  worktree_status: CollabWorktreeStatus;
  is_git_repo: boolean;
  base_commit?: string | null;
  head_commit?: string | null;
  entries?: Array<{
    path: string;
    status: "modified" | "added" | "deleted" | "renamed" | "untracked" | "committed";
    sensitive_filtered?: boolean;
  }>;
  total_count?: number;
  filtered_sensitive_count?: number;
  diff?: string;
  path?: string;
  content?: string;
  start_line?: number;
  end_line?: number;
  total_lines?: number;
  truncated: boolean;
  next_cursor?: string | null;
}

type Entry = NonNullable<InspectPeerResult["entries"]>[number];
type Failure = NonNullable<InspectPeerResult["error_code"]>;

class InspectError extends Error {
  code: Failure;

  constructor(code: Failure) {
    super(code.replaceAll("_", " "));
    this.code = code;
  }
}

const HARDENED_GIT_ARGS = [
  "-c", "core.fsmonitor=", "-c", "diff.external=", "-c", "core.hooksPath=",
  "-c", "core.sshCommand=false", "-c", "core.pager=cat", "-c", "protocol.allow=never",
];

async function runSafeGit(
  cwd: string,
  args: string[],
  { signal, timeoutMs = 15_000, maxOutputBytes = 8 * 1024 * 1024 }: {
    signal?: AbortSignal;
    timeoutMs?: number;
    maxOutputBytes?: number;
  },
): Promise<string | null> {
  signal?.throwIfAborted();
  // Inherited Git overrides could redirect discovery, the index, or config.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key)) delete env[key];
  }
  Object.assign(env, {
    GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_LAZY_FETCH: "1", GIT_LITERAL_PATHSPECS: "1",
  });

  return new Promise((resolve, reject) => {
    const child = spawn("git", [...HARDENED_GIT_ARGS, "-C", cwd, ...args], {
      env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stopped = false;
    function stop() {
      if (stopped) return;
      stopped = true;
      child.kill("SIGKILL");
    }
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    child.on("error", stop);
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("error", stop);
      stream.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxOutputBytes) stop();
        if (!stopped && stream === child.stdout) chunks.push(chunk);
      });
    }
    child.once("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (stopped || code === null) reject(new InspectError("inspect_failed"));
      else resolve(code === 0 ? Buffer.concat(chunks).toString("utf8") : null);
    });
  });
}

function samePath(a: string, b: string) {
  return normalizeContainmentPath(a) === normalizeContainmentPath(b);
}

function posix(value: string) {
  return value.replaceAll("\\", "/");
}

export function isSensitiveInspectPath(relPath: string): boolean {
  return posix(relPath).replace(/^\.\//, "").split("/").some((part) =>
    /^\.git$/i.test(part) || SENSITIVE_PLAN_NAME.test(part) ||
    /^\.env(?:\..+)?$/i.test(part) || /\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(part) ||
    /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|\.(?:npmrc|pypirc|netrc|git-credentials|aws)|credentials\.json|secrets\.[^/]+|service[-_]?account.*\.json)$/i.test(part)
  );
}

function validateRelativeInspectPath(root: string, input: string) {
  if (typeof input !== "string" || !input || /^[\\/]|[\x00-\x1f\x7f-\x9f]/.test(input)) {
    throw new InspectError("invalid_path");
  }
  const parts = posix(input).split("/").filter((part) => part && part !== ".");
  if (!parts.length || parts.includes("..") || /^[a-z]:/i.test(parts[0]!) ||
      (process.platform === "win32" && parts.some((part) => /:|[. ]$/.test(part)))) {
    throw new InspectError("invalid_path");
  }
  const relative = parts.join("/");
  if (isSensitiveInspectPath(relative)) throw new InspectError("sensitive_path_blocked");
  let resolved = root;
  for (const part of parts) {
    resolved = path.join(resolved, part);
    // Deleted paths are valid diff filters. A dangling link, however, is unsafe.
    const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (!stat) continue;
    try {
      resolved = fs.realpathSync.native(resolved);
    } catch {
      throw new InspectError("invalid_path");
    }
    if (!samePath(root, resolved) && !isStrictlyInsidePath(root, resolved)) {
      throw new InspectError("invalid_path");
    }
    if (isSensitiveInspectPath(path.relative(root, resolved))) throw new InspectError("sensitive_path_blocked");
  }
  return { relative, resolved };
}

const READ_LIMIT = 1024 * 1024;
const REDACTION_LOOKAHEAD = 64 * 1024;

function readVerified(root: string, input: string, redact: InspectPeerRequest["redact"], regularOnly = false) {
  const { relative, resolved } = validateRelativeInspectPath(root, input);
  if (regularOnly && !fs.lstatSync(path.join(root, relative), { throwIfNoEntry: false })?.isFile()) {
    throw new InspectError("invalid_path");
  }
  const before = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!before) throw new InspectError("file_not_found");
  if (!before.isFile()) throw new InspectError("invalid_path");

  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const current = fs.lstatSync(resolved, { bigint: true });
    const verified = validateRelativeInspectPath(root, relative);
    if (!opened.isFile() || !current.isFile() || !isStrictlyInsidePath(root, verified.resolved) ||
        !samePath(resolved, verified.resolved) ||
        (opened.ino !== 0n && (opened.dev !== current.dev || opened.ino !== current.ino))) {
      throw new InspectError("invalid_path");
    }
    const buffer = Buffer.alloc(Math.min(Number(opened.size), READ_LIMIT + REDACTION_LOOKAHEAD));
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    const data = buffer.subarray(0, length);
    const binary = data.subarray(0, 8192).includes(0);
    const capped = opened.size > BigInt(READ_LIMIT);
    let text = binary ? "" : redact(data.toString("utf8"));
    if (capped) {
      // Redact across the byte boundary before dropping the incomplete final line.
      text = Buffer.from(text).subarray(0, READ_LIMIT).toString("utf8");
      const lastBreak = text.lastIndexOf("\n");
      text = text.slice(0, Math.max(lastBreak + 1, text.length - 512));
    }
    return { relative, binary, text, capped };
  } finally {
    fs.closeSync(fd);
  }
}

function limit(value: number | undefined, fallback: number, maximum: number) {
  return Number.isFinite(value) ? Math.max(1, Math.min(maximum, Math.trunc(value!))) : fallback;
}

function readPage(root: string, request: InspectPeerRequest, maxChars: number) {
  const file = readVerified(root, request.path ?? "", request.redact);
  if (file.binary) throw new InspectError("binary_file");
  const lines = file.text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const start = limit(request.startLine, 1, Number.MAX_SAFE_INTEGER);
  const count = limit(request.maxLines, 200, 500);
  const selected = lines.slice(start - 1, start - 1 + count);
  const text = selected.join("\n");
  const content = text.slice(0, maxChars);
  const end = start - 1 + (selected.length ? content.split("\n").length : 0);
  return {
    path: file.relative, content, start_line: start, end_line: end, total_lines: lines.length,
    truncated: file.capped || text.length > maxChars || end < lines.length,
  };
}

type Git = (...args: string[]) => Promise<string>;

function checkConfig(list: string, scoped: boolean, gitDir: string, top: string) {
  const fields = list.split("\0");
  for (let i = 0; i < fields.length - 1; i++) {
    const scope = scoped ? fields[i++] : "local";
    if (scope !== "local" && scope !== "worktree") continue;
    const field = fields[i]!;
    const newline = field.indexOf("\n");
    const key = (newline < 0 ? field : field.slice(0, newline)).toLowerCase();
    const value = newline < 0 ? "true" : field.slice(newline + 1);
    if (!value) continue;
    if (/^(filter\..*\.(clean|smudge|process)|diff\..*\.(textconv|command)|diff\.external|core\.hookspath|extensions\.partialclone)$/.test(key) ||
        (key === "core.fsmonitor" && !/^false$/i.test(value)) ||
        (/^(core\.bare|remote\..*\.promisor)$/.test(key) && !/^(false|no|off|0)$/i.test(value)) ||
        (key === "core.worktree" && !samePath(fs.realpathSync(path.resolve(gitDir, value)), top))) {
      throw new InspectError("unsafe_git_config");
    }
  }
}

async function auditRepository(root: string, target: PeerInspectionTarget, signal?: AbortSignal) {
  const topology = await runSafeGit(root, ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"], { signal });
  const prefix = posix(target.repoSubdirPrefix).replace(/\/+$/, "");
  if (topology === null) {
    const expected = prefix.split("/").filter(Boolean).reduce((dir) => path.dirname(dir), root);
    if (fs.existsSync(path.join(expected, ".git")) || fs.existsSync(path.join(root, ".git")) ||
        fs.existsSync(path.join(root, "HEAD")) && fs.existsSync(path.join(root, "objects"))) {
      throw new InspectError("unsafe_git_config");
    }
    return null;
  }
  try {
    const lines = topology.trimEnd().split(/\r?\n/);
    if (lines.length !== 3) throw new InspectError("unsafe_git_config");
    const top = fs.realpathSync(lines[0]!);
    const gitDir = fs.realpathSync(path.resolve(root, lines[1]!));
    const common = fs.realpathSync(path.resolve(root, lines[2]!));
    const canonical = target.canonicalRepoRoot ? fs.realpathSync(target.canonicalRepoRoot) : top;
    const marker = path.join(top, ".git");
    if ((!samePath(top, root) && !isStrictlyInsidePath(top, root)) ||
        posix(path.relative(top, root)) !== prefix || isSensitiveInspectPath(prefix)) {
      throw new InspectError("unsafe_git_config");
    }

    if (samePath(gitDir, common)) {
      if (!samePath(top, canonical) || !samePath(gitDir, marker)) throw new InspectError("unsafe_git_config");
    } else {
      // A linked worktree must be registered in both directions.
      const backlink = path.join(gitDir, "gitdir");
      if (!samePath(path.dirname(gitDir), path.join(common, "worktrees")) ||
          (!samePath(top, canonical) && !samePath(common, path.join(canonical, ".git"))) ||
          !fs.lstatSync(marker).isFile() || !fs.lstatSync(backlink).isFile() || fs.statSync(backlink).size > 32768 ||
          !samePath(path.resolve(gitDir, fs.readFileSync(backlink, "utf8").trimEnd()), marker)) {
        throw new InspectError("unsafe_git_config");
      }
    }

    const git: Git = async (...args) => {
      const output = await runSafeGit(top, args, { signal });
      if (output === null) throw new InspectError("inspect_failed");
      return output;
    };
    checkConfig(await git("config", "--local", "--list", "--null"), false, gitDir, top);
    const worktreeConfig = path.join(gitDir, "config.worktree");
    if (!samePath(gitDir, common) && fs.existsSync(worktreeConfig)) {
      checkConfig(await git("config", "--file", worktreeConfig, "--list", "--null"), false, gitDir, top);
    }
    checkConfig(await git("config", "--list", "--show-scope", "--null"), true, gitDir, top);
    return { git, top, prefix };
  } catch {
    throw new InspectError(signal?.aborted ? "inspect_failed" : "unsafe_git_config");
  }
}

const DIFF_OPTIONS = ["--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--no-color"];

function workingStatus(code: string): Entry["status"] {
  if (code === "??") return "untracked";
  if (code.includes("R")) return "renamed";
  if (code.includes("A")) return "added";
  if (code.includes("D")) return "deleted";
  return "modified";
}

async function manifest(
  git: Git, prefix: string, base: string | null, head: string | null,
  filters: string[], mode: CollabInspectMode,
) {
  const changes = new Map<string, Entry["status"]>();
  const sensitive = new Set<string>();
  const scope = prefix ? prefix + "/" : "";
  function add(name: string, status: Entry["status"], source = false) {
    if (!name.startsWith(scope)) return;
    const relative = name.slice(scope.length);
    if (!relative || (filters.length && !filters.some((f) => relative === f || relative.startsWith(f + "/")))) return;
    if (isSensitiveInspectPath(relative)) sensitive.add(relative);
    else if ((!source || mode === "diff") && !/[\\\x00-\x1f\x7f-\x9f\ufffd]/.test(relative)) {
      changes.set(relative, status);
    }
  }

  const pathspec = prefix || ".";
  if (base && head && base !== head) {
    const committed = await git("diff", "--name-status", "-z", ...DIFF_OPTIONS, base + "..HEAD", "--", pathspec);
    const fields = committed.split("\0");
    for (let i = 0; i < fields.length - 1;) {
      const code = fields[i++]!;
      const previous = fields[i++]!;
      if (/^[RC]/.test(code)) {
        if (code.startsWith("R")) add(previous, "committed", true);
        add(fields[i++]!, "committed");
      } else {
        add(previous, "committed");
      }
    }
  }
  const working = await git("status", "--porcelain=v1", "-z", "-uall", "--ignore-submodules=all", "--", pathspec);
  const records = working.split("\0");
  for (let i = 0; i < records.length - 1; i++) {
    const record = records[i]!;
    const code = record.slice(0, 2);
    add(record.slice(3), workingStatus(code));
    // Porcelain -z puts the destination first, unlike diff --name-status.
    if (/[RC]/.test(code)) {
      const previous = records[++i]!;
      if (code.includes("R")) add(previous, "deleted", true);
    }
  }
  const entries = [...changes.keys()].sort().map((name) => ({ path: name, status: changes.get(name)! }));
  return { entries, filtered_sensitive_count: sensitive.size };
}

function untrackedPatch(name: string, file: ReturnType<typeof readVerified>) {
  const header = "diff --git a/" + name + " b/" + name + "\nnew file mode 100644\n";
  if (file.binary) return header + "Binary files /dev/null and b/" + name + " differ\n";
  if (!file.text) return header;
  const lines = file.text.replace(/\n$/, "").split("\n");
  const body = "+" + lines.join("\n+") + "\n";
  return header + `--- /dev/null\n+++ b/${name}\n@@ -0,0 +1,${lines.length} @@\n` + body;
}

async function trackedPatch(git: Git, prefix: string, ref: string, name: string) {
  const full = prefix ? prefix + "/" + name : name;
  const relative = prefix ? ["--relative=" + prefix] : ["--no-relative"];
  // Even a literal pathspec can match descendants after a file/directory swap.
  // Check Git's NUL-delimited raw names before releasing the patch.
  const output = await git("diff", ...DIFF_OPTIONS, "--no-renames", "--raw", "-z", "-p",
    ...relative, ref, "--", full);
  if (!output) return "";
  const boundary = output.indexOf("\0\0");
  const records = output.slice(0, boundary).split("\0");
  if (boundary < 0 || records.length !== 2 || records[1] !== name) throw new InspectError("inspect_failed");
  return output.slice(boundary + 2);
}

function parseCursor(cursor: string | undefined, size: number) {
  if (cursor === undefined) return { fileIndex: 0, charOffset: 0 };
  if (cursor.length > 256 || !/^[\w-]+$/.test(cursor)) throw new InspectError("inspect_failed");
  const { v, fileIndex, charOffset } = JSON.parse(Buffer.from(cursor, "base64url").toString());
  if (v !== 1 || !Number.isSafeInteger(fileIndex) || fileIndex < 0 || fileIndex > size ||
      !Number.isSafeInteger(charOffset) || charOffset < 0) throw new InspectError("inspect_failed");
  return { fileIndex, charOffset };
}

function pagination(fileIndex: number, charOffset: number, size: number) {
  const truncated = fileIndex < size;
  const next_cursor = truncated
    ? Buffer.from(JSON.stringify({ v: 1, fileIndex, charOffset })).toString("base64url")
    : null;
  return { truncated, next_cursor };
}

function statusPage(all: Entry[], request: InspectPeerRequest, maxChars: number) {
  let { fileIndex, charOffset } = parseCursor(request.cursor, all.length);
  if (charOffset) throw new InspectError("inspect_failed");
  const entries: Entry[] = [];
  let used = 2;
  for (; fileIndex < all.length; fileIndex++) {
    const item = all[fileIndex]!;
    const entry = { ...item, path: request.redact(item.path) };
    used += JSON.stringify(entry).length + (entries.length ? 1 : 0);
    // Keep an individual entry atomic and always advance.
    if (entries.length && used > maxChars) break;
    entries.push(entry);
  }
  return { entries, total_count: all.length, ...pagination(fileIndex, 0, all.length) };
}

function redactUnifiedDiff(patch: string, redact: InspectPeerRequest["redact"]): string {
  return patch.split("\n").map(line => {
    if (/^[+ -]/.test(line) && !line.startsWith("+++ ") && !line.startsWith("--- ")) {
      return line[0] + redact(line.slice(1));
    }
    return redact(line);
  }).join("\n");
}

async function diffPage(
  root: string, git: Git, prefix: string, ref: string | null,
  entries: Entry[], request: InspectPeerRequest, maxChars: number,
) {
  let { fileIndex, charOffset } = parseCursor(request.cursor, entries.length);
  let diff = "";
  let capped = false;
  for (; fileIndex < entries.length && diff.length < maxChars; fileIndex++) {
    request.signal?.throwIfAborted();
    const entry = entries[fileIndex]!;
    let patch: string;
    try {
      if (entry.status === "untracked") {
        const file = readVerified(root, entry.path, request.redact, true);
        capped ||= file.capped;
        patch = untrackedPatch(entry.path, file);
      } else {
        validateRelativeInspectPath(root, entry.path);
        // Unborn HEAD: compute the empty tree ID without writing an object.
        ref ??= (await git("hash-object", "-t", "tree", "--stdin")).trim();
        patch = await trackedPatch(git, prefix, ref, entry.path);
      }
    } catch (error) {
      if (error instanceof InspectError && ["invalid_path", "sensitive_path_blocked", "file_not_found"].includes(error.code)) {
        charOffset = 0;
        continue;
      }
      throw error;
    }
    const redacted = redactUnifiedDiff(patch, request.redact);
    if (charOffset > redacted.length) throw new InspectError("inspect_failed");
    const end = charOffset + maxChars - diff.length;
    diff += redacted.slice(charOffset, end);
    if (end < redacted.length) {
      charOffset = end;
      break;
    }
    charOffset = 0;
  }
  const page = pagination(fileIndex, charOffset, entries.length);
  return { diff, ...page, truncated: capped || page.truncated };
}

export async function inspectPeerWorkspace(
  target: PeerInspectionTarget,
  request: InspectPeerRequest,
): Promise<InspectPeerResult> {
  const result: InspectPeerResult = {
    ok: true, mode: request.mode, worktree_status: target.worktreeStatus,
    is_git_repo: Boolean(target.canonicalRepoRoot), truncated: false,
  };
  function fail(code: Failure) {
    return { ...result, ok: false, error_code: code, error: code.replaceAll("_", " ") };
  }

  if (["removed", "pruned", "missing"].includes(target.worktreeStatus)) return fail("peer_worktree_unavailable");
  let root: string;
  try {
    if (!path.isAbsolute(target.pinnedRoot)) return fail("peer_worktree_unavailable");
    const gitSegment = /(?:^|[\\/])\.git(?:[\\/]|$)/i;
    if (gitSegment.test(target.pinnedRoot)) return fail("invalid_path");
    root = fs.realpathSync(target.pinnedRoot);
    if (gitSegment.test(root)) return fail("invalid_path");
    if (!fs.lstatSync(target.pinnedRoot).isDirectory()) return fail("peer_worktree_unavailable");
    if (!samePath(root, target.pinnedRoot)) return fail("peer_worktree_unavailable");
  } catch {
    return fail("peer_worktree_unavailable");
  }

  try {
    request.signal?.throwIfAborted();
    if (!fs.existsSync(path.join(root, ".git")) &&
        ["HEAD", "objects", "refs"].every(name => fs.existsSync(path.join(root, name)))) {
      return fail("invalid_path");
    }
    const location = await runSafeGit(root, ["rev-parse", "--is-inside-git-dir", "--is-inside-work-tree"],
      { signal: request.signal });
    const [insideGit, insideWorktree] = location?.trim().split(/\r?\n/) ?? [];
    if (insideGit === "true" && insideWorktree !== "true") return fail("invalid_path");
    const maxChars = limit(request.maxChars, 16000, 48000);
    if (request.mode === "read") {
      if (isSensitiveInspectPath(target.repoSubdirPrefix)) return fail("sensitive_path_blocked");
      return { ...result, ...readPage(root, request, maxChars) };
    }
    if (request.mode !== "diff" && request.mode !== "status") return fail("inspect_failed");
    const repo = await auditRepository(root, target, request.signal);
    result.is_git_repo = Boolean(repo);
    if (!repo) {
      if (request.mode === "diff") return fail("not_a_git_repo");
      return { ...result, entries: [], total_count: 0, filtered_sensitive_count: 0 };
    }
    const { git, top, prefix } = repo;
    const filters: string[] = [];
    if (request.mode === "diff") {
      if (request.paths !== undefined && !Array.isArray(request.paths)) return fail("invalid_path");
      const paths = [...(request.paths ?? [])];
      if (request.path !== undefined) paths.push(request.path);
      for (const input of paths) filters.push(validateRelativeInspectPath(root, input).relative);
    }

    const options = { signal: request.signal };
    const head = (await runSafeGit(top, ["rev-parse", "--verify", "HEAD"], options))?.trim() ?? null;
    const base = target.baseCommit;
    result.head_commit = head;
    result.base_commit = base && /^[0-9a-f]{7,40}$/i.test(base) &&
      await runSafeGit(top, ["cat-file", "-e", base + "^{commit}"], options) !== null ? base : null;
    const changes = await manifest(git, prefix, result.base_commit, head, filters, request.mode);
    result.filtered_sensitive_count = changes.filtered_sensitive_count;
    const page = request.mode === "status"
      ? statusPage(changes.entries, request, maxChars)
      : await diffPage(root, git, prefix, result.base_commit ?? head, changes.entries, request, maxChars);
    return { ...result, ...page };
  } catch (error) {
    return fail(error instanceof InspectError ? error.code : "inspect_failed");
  }
}
