import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { StringDecoder } from "node:string_decoder";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { atomicWriteFileSync } from "./user-config.ts";
import { normalizeSessionKey } from "./sessions.ts";
import type {
  EventKind,
  RewindPoint,
  StreamEvent,
  TranscriptCapabilities,
  TranscriptInfo,
} from "./types.ts";

export type { RewindPoint, StreamEvent, TranscriptCapabilities, TranscriptInfo } from "./types.ts";

const requireBuiltin = createRequire(import.meta.url);

export const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
export const MAX_STREAMED_JSONL_BYTES = 64 * 1024 * 1024;
const TRANSCRIPT_CACHE_LIMIT = 32;
const MAX_SCAN_ENTRIES = 20_000;

export type TranscriptFormat = "jsonl" | "json" | "opencode-dir" | "sqlite";

export interface CliTranscriptLocation {
  backend: string;
  sessionId: string;
  path: string;
  format: TranscriptFormat;
  compressed?: boolean;
  capabilities: TranscriptCapabilities;
  dataDir?: string;
}

export interface TranscriptLocateOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  cwd?: string | null;
  workdir?: string | null;
  maxBytes?: number;
}

export interface ReadCliTranscriptOptions extends TranscriptLocateOptions {
  backend?: string;
  sessionId?: string;
  session_id?: string;
  filePath?: string;
  path?: string;
  format?: TranscriptFormat;
}

export interface CliTranscriptReadResult {
  backend: string;
  path: string | null;
  version: string | null;
  capabilities: TranscriptCapabilities;
  events: StreamEvent[];
  raw_line_count: number;
  final_output: string | null;
  last_error: string | null;
  has_trailing_error: boolean;
  first_trailing_error_line: number | null;
  last_activity: string;
  rewind_points: RewindPoint[];
  truncated: boolean;
}

export type RewindMode = "before_error" | "to_line" | "to_seq" | "drop_last_turns";

export interface RewindCliSessionOptions extends TranscriptLocateOptions {
  mode?: RewindMode;
  to_line?: number;
  to_seq?: number;
  drop_turns?: number;
  toLine?: number;
  toSeq?: number;
  dropTurns?: number;
  backupDir?: string;
  backup_dir?: string;
  filePath?: string;
}

export interface RewindCliSessionResult {
  ok: true;
  backend: string;
  session_id: string;
  path: string;
  backup_path: string;
  lines_before: number;
  lines_after: number;
  removed_lines: number;
  transcript: TranscriptInfo;
  final_output: string | null;
  last_error: string | null;
  has_trailing_error: boolean;
  last_activity: string;
}

export interface ForkCliSessionOptions extends TranscriptLocateOptions {
  before_error?: boolean;
  to_line?: number;
  to_seq?: number;
  toLine?: number;
  toSeq?: number;
  filePath?: string;
}

export interface ForkCliSessionResult {
  ok: true;
  backend: string;
  source_session_id: string;
  new_session_id: string;
  path: string;
  source_path: string;
  lines_copied: number;
  transcript: TranscriptInfo;
}

interface ZlibZstd {
  zstdDecompressSync?: (buffer: Buffer, options?: Record<string, unknown>) => Buffer;
  zstdCompressSync?: (input: Buffer | string, options?: Record<string, unknown>) => Buffer;
}

function zstdApi(): ZlibZstd {
  return zlib as unknown as ZlibZstd;
}

function isZstdFile(filePath: string): boolean {
  return /\.zstd?$/i.test(filePath);
}

function zstdWriteAvailable(): boolean {
  return typeof zstdApi().zstdCompressSync === "function";
}

function hasZstdRead(): boolean {
  return typeof zstdApi().zstdDecompressSync === "function";
}

export function isValidTranscriptSessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.trim() === value &&
    !value.startsWith(".") &&
    !value.includes("..") &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.includes("\0")
  );
}

function assertValidSessionId(value: string): void {
  if (!isValidTranscriptSessionId(value)) {
    throw new Error("Invalid or unsafe session_id for native transcript access.");
  }
}

let cachedSqliteSupport: boolean | undefined;
function hasSqliteSupport(): boolean {
  if (cachedSqliteSupport !== undefined) return cachedSqliteSupport;
  try {
    const mod = requireBuiltin("node:sqlite") as { DatabaseSync?: unknown };
    cachedSqliteSupport = typeof mod.DatabaseSync === "function";
  } catch {
    cachedSqliteSupport = false;
  }
  return cachedSqliteSupport;
}

export function getBackendTranscriptCapabilities(
  backend: string,
): TranscriptCapabilities {
  switch (backend) {
    case "claude":
    case "pi":
    case "copilot":
    case "gemini":
    case "qwen":
    case "kimi":
    case "droid":
    case "cursor":
      return { read: true, rewind: true, fork: true, delete: true };
    case "codex":
    case "dsh":
      return { read: true, rewind: true, fork: true, delete: true };
    case "opencode":
    case "goose":
      return { read: true, rewind: true, fork: true, delete: true };
    default:
      return { read: false, rewind: false, fork: false, delete: false };
  }
}

function capsForFile(backend: string, filePath: string, format: TranscriptFormat): TranscriptCapabilities {
  if (format === "sqlite") return { read: true, rewind: false, fork: false, delete: hasSqliteSupport() };
  const base = getBackendTranscriptCapabilities(backend);
  if (isZstdFile(filePath)) {
    const canZstd = hasZstdRead() && zstdWriteAvailable();
    return {
      read: hasZstdRead(),
      rewind: base.rewind && canZstd,
      fork: base.fork && canZstd,
      delete: base.delete,
    };
  }
  return base;
}

function normalizeLocateOptions(
  input?: TranscriptLocateOptions | NodeJS.ProcessEnv | string,
): TranscriptLocateOptions {
  if (!input) return {};
  if (typeof input === "string") return { cwd: input };
  const record = input as Record<string, unknown>;
  const optionKeys = ["env", "home", "cwd", "workdir", "maxBytes"];
  if (optionKeys.some((key) => key in record)) {
    return input as TranscriptLocateOptions;
  }
  return { env: input as NodeJS.ProcessEnv };
}

function resolveHome(options: TranscriptLocateOptions): string {
  const env = options.env ?? process.env;
  const candidate = options.home || env.HOME || env.USERPROFILE || os.homedir();
  return path.resolve(candidate);
}

function expandHomeDir(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(home, value.slice(2));
  }
  return value;
}

function cwdValues(options: TranscriptLocateOptions): string[] {
  const raw = options.cwd || options.workdir;
  return raw && raw.trim() ? [path.resolve(raw), raw] : [];
}

function encodedCwdVariants(cwd: string): string[] {
  const norm = path.resolve(cwd);
  const slash = norm.replace(/\\/g, "/");
  const dash = slash.replace(/[^A-Za-z0-9]/g, "-");
  const compact = slash.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return [...new Set([
    dash,
    `-${dash}-`,
    `--${dash}--`,
    `--${compact}--`,
    slash.replace(/^\/+/, "").replace(/\//g, "-"),
  ])];
}

function safeStat(target: string): fs.Stats | null {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

function isExistingFile(target: string): boolean {
  const stat = safeStat(target);
  return Boolean(stat && stat.isFile());
}

function isExistingDir(target: string): boolean {
  const stat = safeStat(target);
  return Boolean(stat && stat.isDirectory());
}

function safeReaddir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function listImmediateSubdirs(dir: string): string[] {
  return safeReaddir(dir)
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(dir, entry.name));
}

function orderedCwdDirs(root: string, options: TranscriptLocateOptions): string[] {
  const all = listImmediateSubdirs(root);
  const preferred: string[] = [];
  for (const cwd of cwdValues(options)) {
    for (const encoded of encodedCwdVariants(cwd)) {
      const candidate = path.join(root, encoded);
      if (isExistingDir(candidate) && !preferred.includes(candidate)) {
        preferred.push(candidate);
      }
    }
  }
  return [...preferred, ...all.filter((dir) => !preferred.includes(dir))];
}

function collectFiles(
  root: string,
  maxDepth: number,
  predicate: (filePath: string, name: string) => boolean,
  limit = MAX_SCAN_ENTRIES,
): string[] {
  const found: string[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < limit && found.length < limit) {
    const current = queue.shift()!;
    visited += 1;
    for (const entry of safeReaddir(current.dir)) {
      const full = path.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < maxDepth) {
          queue.push({ dir: full, depth: current.depth + 1 });
        }
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (isExistingFile(full) && predicate(full, entry.name)) {
          found.push(full);
          if (found.length >= limit) break;
        }
      }
    }
  }
  return found;
}

function sortNewestFirst(files: string[]): string[] {
  return files
    .map((file) => ({ file, mtime: safeStat(file)?.mtimeMs ?? 0 }))
    .sort((a, b) => b.mtime - a.mtime || b.file.localeCompare(a.file))
    .map((entry) => entry.file);
}

function makeLocation(
  backend: string,
  sessionId: string,
  filePath: string,
  format: TranscriptFormat,
  extra: Partial<CliTranscriptLocation> = {},
): CliTranscriptLocation {
  return {
    backend,
    sessionId,
    path: filePath,
    format,
    capabilities: capsForFile(backend, filePath, format),
    ...extra,
  };
}

function opencodeDataDirs(env: NodeJS.ProcessEnv, home: string): string[] {
  const dirs: string[] = [];
  if (env.OPENCODE_DATA_DIR) dirs.push(expandHomeDir(env.OPENCODE_DATA_DIR, home));
  if (env.XDG_DATA_HOME) dirs.push(path.join(expandHomeDir(env.XDG_DATA_HOME, home), "opencode"));
  dirs.push(path.join(home, ".local", "share", "opencode"));
  if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, "opencode"));
  return [...new Set(dirs)];
}

function gooseDataDirs(env: NodeJS.ProcessEnv, home: string): string[] {
  const dirs: string[] = [];
  if (env.GOOSE_DATA_DIR) dirs.push(expandHomeDir(env.GOOSE_DATA_DIR, home));
  if (env.XDG_DATA_HOME) dirs.push(path.join(expandHomeDir(env.XDG_DATA_HOME, home), "goose"));
  dirs.push(path.join(home, ".local", "share", "goose"));
  if (env.APPDATA) dirs.push(path.join(env.APPDATA, "Block", "goose", "data"));
  dirs.push(path.join(home, "Library", "Application Support", "Block", "goose", "data"));
  return [...new Set(dirs)];
}

function piSessionsRoot(options: TranscriptLocateOptions) {
  const home = resolveHome(options);
  const override = (options.env ?? process.env).PI_CODING_AGENT_DIR;
  return path.join(override ? expandHomeDir(override, home) : path.join(home, ".pi", "agent"), "sessions");
}

function piSessionIdFromFilename(name: string): string | undefined {
  if (!normalizeSessionKey(name).endsWith(".jsonl")) return;
  return name.slice(0, -6).replace(/^\d[\dTtZz.:+-]*_/, "");
}

export function listNativePiSessionIds(options: TranscriptLocateOptions = {}): string[] {
  const ids = new Set<string>();
  let remaining = MAX_SCAN_ENTRIES;
  function scan(dir: string, root: boolean) {
    let handle: fs.Dir | undefined;
    try {
      handle = fs.opendirSync(dir);
      while (remaining > 0) {
        const entry = handle.readSync();
        if (!entry) break;
        remaining--;
        if (root && entry.isDirectory()) {
          scan(path.join(dir, entry.name), false);
        } else if (entry.isFile() || entry.isSymbolicLink()) {
          const id = piSessionIdFromFilename(entry.name);
          if (isValidTranscriptSessionId(id)) ids.add(id);
        }
      }
    } catch {
      // A session directory may be missing or removed during enumeration.
    } finally {
      handle?.closeSync();
    }
  }
  scan(piSessionsRoot(options), true);
  return [...ids];
}

export function locateCliTranscript(
  backend: string,
  sessionId: string,
  inputOptions?: TranscriptLocateOptions | NodeJS.ProcessEnv | string,
): CliTranscriptLocation | null {
  if (!isValidTranscriptSessionId(sessionId) || typeof backend !== "string") return null;
  const options = normalizeLocateOptions(inputOptions);
  const env = options.env ?? process.env;
  const home = resolveHome(options);
  const caps = getBackendTranscriptCapabilities(backend);
  if (!caps.read) return null;

  switch (backend) {
    case "claude": {
      const base = env.CLAUDE_CONFIG_DIR
        ? expandHomeDir(env.CLAUDE_CONFIG_DIR, home)
        : path.join(home, ".claude");
      const projectsRoot = path.join(base, "projects");
      const candidates: string[] = [];
      for (const cwd of cwdValues(options)) {
        for (const encoded of encodedCwdVariants(cwd)) {
          candidates.push(path.join(projectsRoot, encoded, `${sessionId}.jsonl`));
        }
      }
      for (const candidate of candidates) {
        if (isExistingFile(candidate)) return makeLocation(backend, sessionId, candidate, "jsonl");
      }
      for (const dir of listImmediateSubdirs(projectsRoot)) {
        const candidate = path.join(dir, `${sessionId}.jsonl`);
        if (isExistingFile(candidate)) return makeLocation(backend, sessionId, candidate, "jsonl");
      }
      return null;
    }

    case "codex": {
      const base = env.CODEX_HOME
        ? expandHomeDir(env.CODEX_HOME, home)
        : path.join(home, ".codex");
      const sessionsRoot = path.join(base, "sessions");
      const files = collectFiles(
        sessionsRoot,
        4,
        (_file, name) => isCodexRolloutFileForSession(name, sessionId),
      );
      const best = sortNewestFirst(files)[0];
      return best ? makeLocation(backend, sessionId, best, "jsonl", { compressed: isZstdFile(best) }) : null;
    }

    case "pi": {
      const sessionsRoot = piSessionsRoot(options);
      const id = normalizeSessionKey(sessionId);
      const matchesName = (name: string) => normalizeSessionKey(piSessionIdFromFilename(name) ?? "") === id;
      for (const dir of orderedCwdDirs(sessionsRoot, options)) {
        const matches = safeReaddir(dir)
          .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && matchesName(entry.name))
          .map((entry) => path.join(dir, entry.name))
          .filter(isExistingFile);
        const best = sortNewestFirst(matches)[0];
        if (best) return makeLocation(backend, sessionId, best, "jsonl");
      }
      return null;
    }

    case "dsh": {
      const base = env.DSH_HOME
        ? expandHomeDir(env.DSH_HOME, home)
        : path.join(home, ".dsh");
      const bareSid = normalizeSessionKey(sessionId).startsWith("session-") ? sessionId.slice("session-".length) : sessionId;
      if (!isValidTranscriptSessionId(bareSid)) return null;
      const sessionsRoot = path.join(base, "sessions");
      const groupDirs = [sessionsRoot, ...orderedCwdDirs(sessionsRoot, options)];
      const candidates: Array<{ file: string; version: number; mtime: number }> = [];
      const considerFile = (file: string) => {
        const name = normalizeSessionKey(path.basename(file));
        if (!/\.jsonl(?:\.zstd|\.zst)?$/.test(name)) return;
        if (!isExistingFile(file)) return;
        const versionMatch = /^session\.v(\d+)\.jsonl/.exec(name);
        candidates.push({
          file,
          version: versionMatch ? Number(versionMatch[1]) : 0,
          mtime: safeStat(file)?.mtimeMs ?? 0,
        });
      };
      for (const groupDir of groupDirs) {
        if (!isExistingDir(groupDir)) continue;
        const folders = [
          path.join(groupDir, `session-${bareSid}`),
          path.join(groupDir, bareSid),
          path.join(groupDir, sessionId),
        ];
        for (const folder of [...new Set(folders)]) {
          if (!isExistingDir(folder)) continue;
          for (const entry of safeReaddir(folder)) {
            considerFile(path.join(folder, entry.name));
          }
        }
        for (const entry of safeReaddir(groupDir)) {
          if (normalizeSessionKey(entry.name).includes(normalizeSessionKey(bareSid))) considerFile(path.join(groupDir, entry.name));
        }
      }
      candidates.sort((a, b) => b.version - a.version || b.mtime - a.mtime || b.file.localeCompare(a.file));
      const best = candidates[0]?.file;
      return best ? makeLocation(backend, sessionId, best, "jsonl", { compressed: isZstdFile(best) }) : null;
    }

    case "copilot": {
      const base = env.COPILOT_HOME
        ? expandHomeDir(env.COPILOT_HOME, home)
        : path.join(home, ".copilot");
      const primary = path.join(base, "session-state", sessionId, "events.jsonl");
      if (isExistingFile(primary)) return makeLocation(backend, sessionId, primary, "jsonl");
      const fallback = path.join(base, "chats", `${sessionId}.jsonl`);
      if (isExistingFile(fallback)) return makeLocation(backend, sessionId, fallback, "jsonl");
      return null;
    }

    case "gemini":
    case "qwen": {
      const base = backend === "gemini"
        ? (env.GEMINI_CLI_HOME ? expandHomeDir(env.GEMINI_CLI_HOME, home) : path.join(home, ".gemini"))
        : (env.QWEN_HOME ? expandHomeDir(env.QWEN_HOME, home) : path.join(home, ".qwen"));
      const matches: string[] = [];
      for (const root of [path.join(base, "tmp"), path.join(base, "projects")]) {
        for (const file of collectFiles(
          root,
          4,
          (filePath, name) => {
            const file = normalizeSessionKey(name);
            if (!file.includes(normalizeSessionKey(sessionId))) return false;
            if (!file.endsWith(".jsonl") && !file.endsWith(".json")) return false;
            return normalizeSessionKey(path.basename(path.dirname(filePath))) === "chats" || root.endsWith("projects");
          },
        )) {
          matches.push(file);
        }
      }
      const best = sortNewestFirst(matches)[0];
      if (!best) return null;
      return makeLocation(backend, sessionId, best, normalizeSessionKey(best).endsWith(".json") ? "json" : "jsonl");
    }

    case "kimi": {
      const bases: string[] = [];
      for (const value of [env.KIMI_CODE_HOME, env.KIMI_HOME]) {
        if (value) bases.push(expandHomeDir(value, home));
      }
      bases.push(path.join(home, ".kimi-code"), path.join(home, ".kimi"));
      const suffixes = [
        path.join("agents", "main", "wire.jsonl"),
        "wire.jsonl",
        "context.jsonl",
      ];
      for (const base of [...new Set(bases)]) {
        const sessionsRoot = path.join(base, "sessions");
        const sessionDirs: string[] = [];
        for (const groupDir of listImmediateSubdirs(sessionsRoot)) {
          sessionDirs.push(path.join(groupDir, sessionId));
        }
        sessionDirs.push(path.join(sessionsRoot, sessionId));
        for (const sessionDir of sessionDirs) {
          for (const suffix of suffixes) {
            const candidate = path.join(sessionDir, suffix);
            if (isExistingFile(candidate)) return makeLocation(backend, sessionId, candidate, "jsonl");
          }
        }
      }
      return null;
    }

    case "droid": {
      const base = env.FACTORY_HOME
        ? expandHomeDir(env.FACTORY_HOME, home)
        : path.join(home, ".factory");
      const candidates = [path.join(base, "sessions", `${sessionId}.jsonl`)];
      for (const root of [path.join(base, "sessions"), path.join(base, "projects")]) {
        for (const dir of listImmediateSubdirs(root)) {
          candidates.push(path.join(dir, `${sessionId}.jsonl`));
        }
      }
      for (const candidate of candidates) {
        if (isExistingFile(candidate)) return makeLocation(backend, sessionId, candidate, "jsonl");
      }
      return null;
    }

    case "cursor": {
      const base = env.CURSOR_HOME
        ? expandHomeDir(env.CURSOR_HOME, home)
        : path.join(home, ".cursor");
      for (const projectDir of listImmediateSubdirs(path.join(base, "projects"))) {
        const transcriptsDir = path.join(projectDir, "agent-transcripts");
        const flat = path.join(transcriptsDir, `${sessionId}.jsonl`);
        if (isExistingFile(flat)) return makeLocation(backend, sessionId, flat, "jsonl");
        const nestedDir = path.join(transcriptsDir, sessionId);
        if (isExistingDir(nestedDir)) {
          const nested = safeReaddir(nestedDir)
            .filter((entry) => entry.isFile() && normalizeSessionKey(entry.name).endsWith(".jsonl") && entry.name !== "subagents")
            .map((entry) => path.join(nestedDir, entry.name))
            .filter((file) => !normalizeSessionKey(file).split(path.sep).includes("subagents"));
          const best = sortNewestFirst(nested)[0];
          if (best) return makeLocation(backend, sessionId, best, "jsonl");
        }
      }
      return null;
    }

    case "opencode": {
      for (const dataDir of opencodeDataDirs(env, home)) {
        const legacyDir = path.join(dataDir, "storage", "message", sessionId);
        if (isExistingDir(legacyDir) && safeReaddir(legacyDir).some((entry) => entry.isFile() && entry.name.endsWith(".json"))) {
          return makeLocation(backend, sessionId, legacyDir, "opencode-dir", {
            dataDir,
            capabilities: { read: true, rewind: true, fork: true, delete: true },
          });
        }
        const dbPath = path.join(dataDir, "opencode.db");
        if (isExistingFile(dbPath) && sqliteTranscriptDbUsable(dbPath, "opencode")) {
          return makeLocation(backend, sessionId, dbPath, "sqlite", {
            dataDir,
            capabilities: { read: true, rewind: false, fork: false, delete: hasSqliteSupport() },
          });
        }
      }
      return null;
    }

    case "goose": {
      for (const dataDir of gooseDataDirs(env, home)) {
        const legacy = path.join(dataDir, "sessions", `${sessionId}.jsonl`);
        if (isExistingFile(legacy)) {
          return makeLocation(backend, sessionId, legacy, "jsonl", {
            dataDir,
            capabilities: { read: true, rewind: true, fork: true, delete: true },
          });
        }
        const dbPath = path.join(dataDir, "sessions", "sessions.db");
        if (isExistingFile(dbPath) && sqliteTranscriptDbUsable(dbPath, "goose")) {
          return makeLocation(backend, sessionId, dbPath, "sqlite", {
            dataDir,
            capabilities: { read: true, rewind: false, fork: false, delete: hasSqliteSupport() },
          });
        }
      }
      return null;
    }

    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Atomic file + cache helpers
// ---------------------------------------------------------------------------

function atomicWriteData(targetPath: string, data: string | Buffer): void {
  if (typeof data === "string") {
    atomicWriteFileSync(targetPath, data);
    return;
  }
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // ignore unsupported chmod
  }
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, data, { mode: 0o600, flag: "wx" });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // ignore
    }
    let renamed = false;
    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.renameSync(tmpPath, targetPath);
        renamed = true;
        break;
      } catch (error) {
        lastError = error;
        const code = error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
        if (process.platform === "win32" && ["EPERM", "EBUSY", "EACCES"].includes(code)) {
          const until = Date.now() + 15 * (attempt + 1);
          while (Date.now() < until) {
            // retry briefly on Windows file locks
          }
          continue;
        }
        break;
      }
    }
    if (!renamed) throw lastError instanceof Error ? lastError : new Error("Atomic rename failed.");
  } finally {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
  }
}

function encodeFileContent(filePath: string, text: string): Buffer | string {
  if (isZstdFile(filePath)) {
    const compress = zstdApi().zstdCompressSync;
    if (!compress) throw new Error("Node zstd compression is unavailable on this runtime.");
    return compress(Buffer.from(text, "utf8"));
  }
  return text;
}

function decodeFileBuffer(filePath: string, raw: Buffer, maxBytes: number): { text: string; truncated: boolean } {
  if (isZstdFile(filePath)) {
    const decompress = zstdApi().zstdDecompressSync;
    if (!decompress) throw new Error("Node zstd decompression is unavailable on this runtime.");
    const decoded = decompress(raw, { maxOutputLength: maxBytes });
    if (decoded.byteLength > maxBytes) throw new Error("Transcript exceeds maximum supported size.");
    return { text: decoded.toString("utf8"), truncated: false };
  }
  const truncated = raw.byteLength > maxBytes;
  let slice = truncated ? raw.subarray(0, maxBytes) : raw;
  if (truncated) {
    const lastNewline = slice.lastIndexOf(10);
    if (lastNewline >= 0) slice = slice.subarray(0, lastNewline);
  }
  return { text: slice.toString("utf8"), truncated };
}

function readBoundedBuffer(filePath: string, maxBytes: number): Buffer {
  const stat = fs.statSync(filePath);
  const length = Math.min(stat.size, maxBytes);
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const read = fs.readSync(fd, buffer, offset, length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return offset === length ? buffer : buffer.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

const transcriptCache = new Map<string, CliTranscriptReadResult>();

export function invalidateTranscriptCache(filePath?: string): void {
  if (!filePath) {
    transcriptCache.clear();
    return;
  }
  for (const key of transcriptCache.keys()) {
    if (key.startsWith(`${filePath}\0`) || key.startsWith(`${filePath}${path.sep}`)) {
      transcriptCache.delete(key);
    }
  }
}

function cachePut(key: string, value: CliTranscriptReadResult): void {
  if (transcriptCache.has(key)) transcriptCache.delete(key);
  transcriptCache.set(key, value);
  while (transcriptCache.size > TRANSCRIPT_CACHE_LIMIT) {
    const oldest = transcriptCache.keys().next().value as string | undefined;
    if (!oldest) break;
    transcriptCache.delete(oldest);
  }
}

// ---------------------------------------------------------------------------
// Event parsing helpers
// ---------------------------------------------------------------------------

type AnyRecord = Record<string, unknown>;

function asRecord(value: unknown): AnyRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as AnyRecord) : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

function textFromContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((entry) => {
        if (typeof entry === "string") return entry;
        const rec = asRecord(entry);
        if (!rec) return "";
        if (typeof rec.text === "string") return rec.text;
        if (typeof rec.content === "string") return rec.content;
        if (rec.type === "input_text" || rec.type === "output_text") return firstString(rec.text, rec.content) ?? "";
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  const rec = asRecord(value);
  if (rec) return firstString(rec.text, rec.content, rec.message) ?? "";
  return "";
}

function formatToolValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function parseTimestamp(record: AnyRecord, fallback: number): number {
  const direct = firstString(record.timestamp, record.ts, record.createdAt, record.created_at, record.time);
  if (direct) {
    const numeric = Number(direct);
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric < 1e12 ? numeric * 1000 : numeric;
    }
    const parsed = Date.parse(direct);
    if (Number.isFinite(parsed)) return parsed;
  }
  const numeric = record.timestamp ?? record.created_at ?? record.ts;
  if (typeof numeric === "number" && Number.isFinite(numeric) && numeric > 0) {
    return numeric < 1e12 ? numeric * 1000 : numeric;
  }
  const timeObj = asRecord(record.time);
  const created = timeObj?.created;
  if (typeof created === "number" && Number.isFinite(created)) return created;
  return fallback;
}

function errorTextFrom(record: AnyRecord, message?: AnyRecord | null): string {
  const err = record.error ?? message?.error;
  const errRec = asRecord(err);
  return (
    firstString(
      errRec?.message,
      typeof err === "string" ? err : null,
      record.errorMessage,
      message?.errorMessage,
      typeof record.message === "string" ? record.message : null,
      record.error_text,
      record.text,
      textFromContent(record.content),
      textFromContent(message?.content),
    ) ?? "Error"
  );
}

class EventCollector {
  events: StreamEvent[] = [];
  private fallbackTs: number;

  constructor(fallbackTs: number) {
    this.fallbackTs = fallbackTs;
  }

  push(kind: EventKind, title: string, text: string, rawLine: number, tsMs?: number): void {
    const cleanText = (text || "").trim() ? text : kind === "message" || kind === "thinking" ? "" : title;
    if ((kind === "message" || kind === "thinking") && !cleanText.trim()) return;
    this.events.push({
      seq: this.events.length + 1,
      ts_ms: tsMs && Number.isFinite(tsMs) ? tsMs : this.fallbackTs,
      kind,
      title: title || kind,
      text: cleanText,
      raw_line: rawLine,
    });
  }
}

const CLAUDE_NOISE_TYPES = new Set([
  "api-request",
  "api-request-blob",
  "api-request-route",
  "api-request-shape",
  "atis-latch",
  "queue-operation",
  "last-prompt",
  "cost-state",
  "attachment",
  "tools-used",
]);

function parseClaudeRecord(obj: AnyRecord, rawLine: number, ts: number, out: EventCollector): void {
  const type = typeof obj.type === "string" ? obj.type : "";
  if (CLAUDE_NOISE_TYPES.has(type)) return;
  const message = asRecord(obj.message);
  if (type === "assistant" && (obj.isApiErrorMessage === true || message?.isApiErrorMessage === true)) {
    out.push("error", "Claude API error", errorTextFrom(obj, message), rawLine, ts);
    return;
  }
  if (type === "user") {
    const content = message?.content ?? obj.content;
    if (typeof content === "string") {
      if (content.trim()) out.push("status", "User prompt", content, rawLine, ts);
      return;
    }
    const blocks = asArray(content);
    const promptParts: string[] = [];
    for (const block of blocks) {
      if (typeof block === "string") {
        promptParts.push(block);
        continue;
      }
      const b = asRecord(block);
      if (!b) continue;
      const bType = typeof b.type === "string" ? b.type : "";
      if (bType === "tool_result") {
        const isError = b.is_error === true || b.isError === true;
        out.push("tool_result", isError ? "Tool error" : "Tool result", textFromContent(b.content) || formatToolValue(b.content ?? b.text), rawLine, ts);
      } else if (bType === "text" || !bType) {
        const t = firstString(b.text, typeof block === "string" ? block : null);
        if (t) promptParts.push(t);
      }
    }
    const promptText = promptParts.join("\n");
    if (promptText.trim()) out.push("status", "User prompt", promptText, rawLine, ts);
    return;
  }
  if (type === "assistant") {
    const content = message?.content ?? obj.content;
    if (typeof content === "string") {
      out.push("message", "Assistant message", content, rawLine, ts);
      return;
    }
    for (const block of asArray(content)) {
      if (typeof block === "string") {
        out.push("message", "Assistant message", block, rawLine, ts);
        continue;
      }
      const b = asRecord(block);
      if (!b) continue;
      switch (b.type) {
        case "thinking":
          out.push("thinking", "Thinking", firstString(b.thinking, b.text) ?? "", rawLine, ts);
          break;
        case "tool_use":
          out.push("tool_call", `Tool call: ${firstString(b.name) ?? "tool"}`, formatToolValue(b.input ?? b.arguments ?? {}), rawLine, ts);
          break;
        case "text":
          out.push("message", "Assistant message", firstString(b.text) ?? "", rawLine, ts);
          break;
        default:
          break;
      }
    }
  }
}

function parseCodexRecord(
  obj: AnyRecord,
  rawLine: number,
  ts: number,
  out: EventCollector,
  state: { turnHasAssistantMessage: boolean },
): void {
  const type = obj.type;
  const payload = asRecord(obj.payload);
  if (type === "response_item" && payload) {
    const pType = payload.type;
    if (pType === "message") {
      const role = payload.role;
      const text = textFromContent(payload.content);
      if (role === "user") {
        state.turnHasAssistantMessage = false;
        if (text.trim()) out.push("status", "User prompt", text, rawLine, ts);
      } else if (role === "assistant") {
        if (text.trim()) {
          state.turnHasAssistantMessage = true;
          out.push("message", "Assistant message", text, rawLine, ts);
        }
      }
    } else if (pType === "reasoning") {
      const summary = asArray(payload.summary).map((s) => textFromContent(s)).filter(Boolean).join("\n");
      const content = summary || textFromContent(payload.content);
      out.push("thinking", "Thinking", content, rawLine, ts);
    } else if (pType === "function_call" || pType === "custom_tool_call") {
      const name = firstString(payload.name) ?? "tool";
      out.push("tool_call", `Tool call: ${name}`, formatToolValue(payload.arguments ?? payload.input ?? ""), rawLine, ts);
    } else if (pType === "function_call_output" || pType === "custom_tool_call_output") {
      out.push("tool_result", "Tool result", textFromContent(payload.output) || formatToolValue(payload.output ?? ""), rawLine, ts);
    }
    return;
  }
  if (type === "event_msg" && payload) {
    if (payload.type === "task_complete") {
      const message = firstString(payload.last_agent_message);
      if (message && !state.turnHasAssistantMessage) {
        out.push("message", "Assistant message", message, rawLine, ts);
      }
      state.turnHasAssistantMessage = false;
    } else if (payload.type === "error" || payload.type === "turn_aborted") {
      out.push("error", "Codex error", errorTextFrom(payload), rawLine, ts);
    }
  }
}

function parsePiRecord(obj: AnyRecord, rawLine: number, ts: number, out: EventCollector): void {
  if (obj.type !== "message") return;
  const message = asRecord(obj.message);
  if (!message) return;
  const role = message.role;
  const content = message.content;
  if (role === "user") {
    const text = textFromContent(content);
    if (text.trim()) out.push("status", "User prompt", text, rawLine, ts);
    return;
  }
  if (role === "assistant") {
    const hasError = message.stopReason === "error" || Boolean(message.errorMessage) || Boolean(message.error);
    if (hasError && (!Array.isArray(content) || content.length === 0)) {
      out.push("error", "Pi error", errorTextFrom(message, message) || "Pi error", rawLine, ts);
      return;
    }
    if (typeof content === "string") {
      out.push("message", "Assistant message", content, rawLine, ts);
      if (hasError) out.push("error", "Pi error", errorTextFrom(message, message) || "Pi error", rawLine, ts);
      return;
    }
    for (const block of asArray(content)) {
      const b = asRecord(block);
      if (!b) {
        if (typeof block === "string") out.push("message", "Assistant message", block, rawLine, ts);
        continue;
      }
      if (b.type === "thinking") {
        out.push("thinking", "Thinking", firstString(b.thinking, b.text) ?? "", rawLine, ts);
      } else if (b.type === "toolCall" || b.type === "tool_call") {
        out.push("tool_call", `Tool call: ${firstString(b.name, b.toolName) ?? "tool"}`, formatToolValue(b.arguments ?? b.args ?? b.input ?? {}), rawLine, ts);
      } else if (b.type === "text") {
        out.push("message", "Assistant message", firstString(b.text) ?? "", rawLine, ts);
      }
    }
    if (hasError) out.push("error", "Pi error", errorTextFrom(message, message) || "Pi error", rawLine, ts);
    return;
  }
  if (role === "toolResult" || role === "tool_result") {
    const toolName = firstString(message.toolName, message.tool_name, message.name) ?? "tool";
    const isError = message.isError === true || message.is_error === true;
    out.push("tool_result", isError ? `Tool error: ${toolName}` : `Tool result: ${toolName}`, textFromContent(content) || formatToolValue(content), rawLine, ts);
  }
}

function dshContentSource(obj: AnyRecord): unknown {
  const msg = asRecord(obj.message);
  const data = asRecord(obj.data);
  const dataMsg = asRecord(data?.message);
  return obj.content ?? msg?.content ?? dataMsg?.content ?? data?.content ?? obj.payload;
}

function parseDshRecord(obj: AnyRecord, rawLine: number, ts: number, out: EventCollector): void {
  const type = typeof obj.type === "string" ? obj.type : "";
  if (type === "user/message" || type === "user_message") {
    const text = textFromContent(dshContentSource(obj)) || firstString(obj.text) || "";
    if (text.trim()) out.push("status", "User prompt", text, rawLine, ts);
    return;
  }
  if (type === "assistant/message" || type === "assistant_message") {
    const content = dshContentSource(obj);
    if (typeof content === "string") {
      out.push("message", "Assistant message", content, rawLine, ts);
      return;
    }
    for (const block of asArray(content)) {
      const b = asRecord(block);
      if (!b) continue;
      if (b.type === "reasoning" || b.type === "thinking") {
        out.push("thinking", "Thinking", firstString(b.text, b.reasoning, b.thinking) ?? "", rawLine, ts);
      } else if (b.type === "tool_use" || b.type === "tool_call") {
        out.push("tool_call", `Tool call: ${firstString(b.name, b.toolName) ?? "tool"}`, formatToolValue(b.input ?? b.args ?? b.arguments ?? {}), rawLine, ts);
      } else if (b.type === "text") {
        out.push("message", "Assistant message", firstString(b.text) ?? "", rawLine, ts);
      }
    }
    return;
  }
  if (type === "tool/result" || type === "tool_result") {
    out.push("tool_result", "Tool result", textFromContent(dshContentSource(obj)) || firstString(obj.text) || formatToolValue(obj.result ?? obj.data ?? ""), rawLine, ts);
    return;
  }
  if (type === "error" || type === "turn/error" || type === "step/error") {
    out.push("error", "DSH error", errorTextFrom(obj), rawLine, ts);
  }
}

function parseCopilotRecord(obj: AnyRecord, rawLine: number, ts: number, out: EventCollector): boolean {
  const type = typeof obj.type === "string" ? obj.type : "";
  const data = asRecord(obj.data) ?? obj;
  if (type === "user.message") {
    const text = textFromContent(data.content) || firstString(data.text, data.message) || "";
    if (text.trim()) out.push("status", "User prompt", text, rawLine, ts);
    return true;
  }
  if (type === "assistant.message") {
    const text = textFromContent(data.content) || firstString(data.text, data.message) || "";
    if (text.trim()) out.push("message", "Assistant message", text, rawLine, ts);
    for (const req of asArray(data.toolRequests)) {
      const r = asRecord(req);
      if (!r) continue;
      out.push("tool_call", `Tool call: ${firstString(r.name, r.toolName) ?? "tool"}`, formatToolValue(r.arguments ?? r.args ?? r.input ?? {}), rawLine, ts);
    }
    return true;
  }
  if (type === "assistant.reasoning") {
    out.push("thinking", "Thinking", textFromContent(data.content) || firstString(data.text, data.reasoning) || "", rawLine, ts);
    return true;
  }
  if (type === "tool.execution_start") {
    const name = firstString(data.toolName, data.tool, data.name) ?? "tool";
    out.push("tool_call", `Tool call: ${name}`, formatToolValue(data.arguments ?? data.args ?? data.input ?? data.parameters ?? {}), rawLine, ts);
    return true;
  }
  if (type === "tool.execution_complete") {
    const isError = data.success === false || data.isError === true || Boolean(data.error);
    out.push("tool_result", isError ? "Tool error" : "Tool result", textFromContent(data.result ?? data.output) || firstString(data.message, data.text) || formatToolValue(data.result ?? data.output ?? ""), rawLine, ts);
    return true;
  }
  if (type === "session.error" || type === "assistant.error") {
    out.push("error", "Copilot error", errorTextFrom(data), rawLine, ts);
    return true;
  }
  return false;
}

function pushGenericContentBlocks(
  blocks: unknown[],
  rawLine: number,
  ts: number,
  out: EventCollector,
): void {
  for (const block of blocks) {
    if (typeof block === "string") {
      out.push("message", "Assistant message", block, rawLine, ts);
      continue;
    }
    const b = asRecord(block);
    if (!b) continue;
    const type = typeof b.type === "string" ? b.type : "";
    const fnCall = asRecord(b.functionCall);
    const fnResp = asRecord(b.functionResponse);
    if (fnCall) {
      const name = firstString(fnCall.name) ?? "tool";
      out.push("tool_call", `Tool call: ${name}`, formatToolValue(fnCall.args ?? fnCall.arguments ?? {}), rawLine, ts);
    } else if (fnResp) {
      out.push("tool_result", "Tool result", textFromContent(fnResp.response ?? fnResp.content) || formatToolValue(fnResp.response ?? fnResp), rawLine, ts);
    } else if (b.thought === true) {
      out.push("thinking", "Thinking", firstString(b.text, b.thoughtText) ?? "", rawLine, ts);
    } else if (type === "text" || type === "input_text" || type === "output_text" || (!type && typeof b.text === "string")) {
      out.push("message", "Assistant message", firstString(b.text, b.content) ?? "", rawLine, ts);
    } else if (type === "thinking" || type === "thought" || type === "reasoning") {
      out.push("thinking", "Thinking", firstString(b.thinking, b.thought, b.text, b.summary) ?? "", rawLine, ts);
    } else if (type === "tool_use" || type === "tool_call" || type === "functionCall" || type === "toolRequest") {
      const fn = asRecord(b.function);
      const name = firstString(b.name, b.toolName, fn?.name) ?? "tool";
      out.push("tool_call", `Tool call: ${name}`, formatToolValue(b.input ?? b.args ?? b.arguments ?? fn?.arguments ?? {}), rawLine, ts);
    } else if (type === "tool_result" || type === "functionResponse" || type === "toolResponse") {
      const isError = b.is_error === true || b.isError === true || Boolean(b.error);
      out.push("tool_result", isError ? "Tool error" : "Tool result", textFromContent(b.content ?? b.result ?? b.response) || formatToolValue(b.content ?? b.result ?? b.response ?? ""), rawLine, ts);
    }
  }
}

function parseGenericRecord(obj: AnyRecord, rawLine: number, ts: number, out: EventCollector): void {
  const recordError = obj.isApiErrorMessage === true || obj.type === "error" || (obj.error !== undefined && obj.error !== null && obj.error !== false);
  if (recordError) {
    out.push("error", "CLI error", errorTextFrom(obj), rawLine, ts);
    return;
  }

  let body: AnyRecord = obj;
  const nestedMessage = asRecord(obj.message);
  const data = asRecord(obj.data);
  const dataMessage = asRecord(data?.message);
  if (nestedMessage && (nestedMessage.role || nestedMessage.content !== undefined || nestedMessage.parts)) {
    body = { ...obj, ...nestedMessage };
  } else if (dataMessage && (dataMessage.role || dataMessage.content !== undefined)) {
    body = { ...obj, ...dataMessage };
  } else if (data && (data.role || data.content !== undefined) && typeof obj.type === "string" && obj.type.startsWith("context.")) {
    body = { ...obj, ...data };
  }

  let role = firstString(body.role, body.author && asRecord(body.author)?.name) ?? "";
  const typeStr = typeof obj.type === "string" ? obj.type : "";
  if (!role) {
    if (typeStr === "gemini" || typeStr === "model" || typeStr === "assistant" || typeStr === "assistant/message") role = "assistant";
    else if (typeStr === "user" || typeStr === "user/message") role = "user";
    else if (typeStr === "tool" || typeStr === "tool_result") role = "tool";
  }
  if (role === "model" || role === "gemini") role = "assistant";
  if (role === "system" || role === "developer") return;

  const stopReason = firstString(body.stopReason, body.stop_reason, body.finishReason);
  if (stopReason === "error" || body.isApiErrorMessage === true || body.errorMessage) {
    out.push("error", "CLI error", errorTextFrom(body), rawLine, ts);
  }

  const contentRecord = asRecord(body.content);
  const content = contentRecord && Array.isArray(contentRecord.parts)
    ? contentRecord.parts
    : (body.content ?? body.parts ?? body.text);
  const blocks = Array.isArray(content) ? content : null;
  const toolCalls = [...asArray(body.tool_calls), ...asArray(body.toolCalls)];
  const thoughts = [...asArray(body.thoughts)];

  if (role === "user") {
    const userTexts: string[] = [];
    const toolResults: AnyRecord[] = [];
    if (typeof content === "string") userTexts.push(content);
    for (const block of blocks ?? []) {
      if (typeof block === "string") {
        userTexts.push(block);
        continue;
      }
      const b = asRecord(block);
      if (!b) continue;
      if (b.type === "tool_result" || b.type === "functionResponse" || b.type === "toolResponse" || b.functionResponse) {
        toolResults.push(b.functionResponse ? { ...asRecord(b.functionResponse), content: asRecord(b.functionResponse)?.response } : b);
      } else if (b.functionCall) {
        const fc = asRecord(b.functionCall)!;
        out.push("tool_call", `Tool call: ${firstString(fc.name) ?? "tool"}`, formatToolValue(fc.args ?? {}), rawLine, ts);
      }
      else if (b.type !== "thinking" && b.type !== "tool_use") {
        const t = firstString(b.text, b.content);
        if (t) userTexts.push(t);
      }
    }
    if (!userTexts.length && blocks === null) {
      const fallback = firstString(body.prompt, body.input);
      if (fallback) userTexts.push(fallback);
    }
    const promptText = userTexts.join("\n");
    if (promptText.trim()) out.push("status", "User prompt", promptText, rawLine, ts);
    for (const tr of toolResults) {
      const isError = tr.is_error === true || tr.isError === true;
      out.push("tool_result", isError ? "Tool error" : "Tool result", textFromContent(tr.content ?? tr.response) || formatToolValue(tr.content ?? tr.response ?? ""), rawLine, ts);
    }
    return;
  }

  if (role === "tool") {
    out.push("tool_result", "Tool result", textFromContent(content) || formatToolValue(content), rawLine, ts);
    return;
  }

  if (role === "assistant") {
    for (const thought of thoughts) {
      const t = asRecord(thought);
      const text = t ? firstString(t.description, t.text, t.thought, t.subject) : typeof thought === "string" ? thought : null;
      if (text) out.push("thinking", "Thinking", text, rawLine, ts);
    }
    if (blocks) {
      for (const block of blocks) {
        if (typeof block === "string") out.push("message", "Assistant message", block, rawLine, ts);
        else if (asRecord(block)?.type === "tool_result" || asRecord(block)?.type === "toolResponse") pushGenericContentBlocks([block], rawLine, ts, out);
        else {
          const single = asRecord(block);
          if (single && (single.type === "thinking" || single.type === "thought")) {
            out.push("thinking", "Thinking", firstString(single.thinking, single.text, single.thought) ?? "", rawLine, ts);
          } else if (single && (single.type === "tool_use" || single.type === "tool_call" || single.type === "functionCall" || single.type === "toolRequest" || single.functionCall)) {
            pushGenericContentBlocks([single], rawLine, ts, out);
          } else if (single && single.thought === true) {
            out.push("thinking", "Thinking", firstString(single.text) ?? "", rawLine, ts);
          } else {
            const t = typeof block === "string" ? block : firstString(single?.text, single?.content);
            if (t) out.push("message", "Assistant message", t, rawLine, ts);
          }
        }
      }
    } else {
      const text = textFromContent(content) || firstString(body.message, body.output) || "";
      if (text.trim()) out.push("message", "Assistant message", text, rawLine, ts);
    }
    for (const tc of toolCalls) {
      const t = asRecord(tc);
      if (!t) continue;
      pushGenericContentBlocks([{ type: "tool_call", ...t }], rawLine, ts, out);
    }
    if (!blocks && toolCalls.length === 0 && content === undefined && textFromContent(obj).trim()) {
      out.push("message", "Assistant message", textFromContent(obj), rawLine, ts);
    }
  }
}

// ---------------------------------------------------------------------------
// SQLite readers (read-only, defensive schema introspection)
// ---------------------------------------------------------------------------

function sqliteTranscriptDbUsable(dbPath: string, backend: string): boolean {
  const handle = openSqliteReadOnly(dbPath);
  if (!handle) return false;
  try {
    const names = tableNames(handle.db).map((name) => name.toLowerCase());
    return backend === "opencode"
      ? names.includes("message") || names.includes("messages")
      : names.includes("messages") || names.includes("message");
  } catch {
    return false;
  } finally {
    handle.close();
  }
}

function openSqliteReadOnly(dbPath: string): { db: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[]; get: (...args: unknown[]) => unknown } }; close: () => void } | null {
  try {
    const mod = requireBuiltin("node:sqlite") as { DatabaseSync?: new (path: string, options?: Record<string, unknown>) => unknown };
    if (!mod.DatabaseSync) return null;
    const instance = new mod.DatabaseSync(dbPath, { readOnly: true }) as {
      prepare: (sql: string) => { all: (...args: unknown[]) => unknown[]; get: (...args: unknown[]) => unknown };
      close: () => void;
    };
    return { db: instance, close: () => { try { instance.close(); } catch { /* ignore */ } } };
  } catch {
    return null;
  }
}

function quoteIdent(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function tableNames(db: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] } }): string[] {
  try {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as AnyRecord[];
    return rows.map((row) => String(row.name)).filter(Boolean);
  } catch {
    return [];
  }
}

function tableColumns(db: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] } }, table: string): string[] {
  try {
    const rows = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all() as AnyRecord[];
    return rows.map((row) => String(row.name)).filter(Boolean);
  } catch {
    return [];
  }
}

/** Strict schema introspection for writable cleanup: propagate SQLite errors (locks/corruption). */
function tableNamesStrict(db: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] } }): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as AnyRecord[];
  return rows.map((row) => String(row.name)).filter(Boolean);
}

function tableColumnsStrict(
  db: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] } },
  table: string,
): string[] {
  const rows = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all() as AnyRecord[];
  return rows.map((row) => String(row.name)).filter(Boolean);
}

/** Exact Codex rollout filename matcher: <sid>.jsonl[.zst] or rollout-<ts>-<sid>.jsonl[.zst]. */
function isCodexRolloutFileForSession(name: string, sessionId: string): boolean {
  const filename = normalizeSessionKey(name);
  const id = normalizeSessionKey(sessionId);
  const match = /^rollout-\d{4}-\d{2}-\d{2}T(?:\d{2}-\d{2}-\d{2}|\d{2}:\d{2}:\d{2})(?:\.\d+Z?|-\d{3}Z|Z)?-(.+?)\.jsonl(?:\.zst)?$/i.exec(filename);
  if (match) return match[1] === id;
  return filename === `${id}.jsonl` || filename === `${id}.jsonl.zst`;
}

function findColumn(columns: string[], candidates: string[]): string | null {
  for (const candidate of candidates) {
    const found = columns.find((col) => col.toLowerCase() === candidate.toLowerCase());
    if (found) return found;
  }
  return null;
}

function querySafe(
  db: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] } },
  sql: string,
  params: unknown[],
): AnyRecord[] {
  try {
    return db.prepare(sql).all(...params) as AnyRecord[];
  } catch {
    return [];
  }
}

function rowPayload(row: AnyRecord): AnyRecord {
  for (const key of ["data", "json", "content_json", "contentJson", "payload"]) {
    if (typeof row[key] === "string") {
      try {
        const parsed = JSON.parse(row[key] as string);
        const rec = asRecord(parsed);
        if (rec) return { ...row, ...rec };
      } catch {
        // keep row fields
      }
    }
  }
  return row;
}

function readSqliteEvents(location: CliTranscriptLocation, out: EventCollector): number {
  const handle = openSqliteReadOnly(location.path);
  if (!handle) return 0;
  try {
    const names = tableNames(handle.db);
    const lower = new Map(names.map((name) => [name.toLowerCase(), name]));
    if (location.backend === "opencode") {
      const messageTable = lower.get("message") ?? lower.get("messages");
      if (!messageTable) return 0;
      const cols = tableColumns(handle.db, messageTable);
      const sidCol = findColumn(cols, ["session_id", "sessionID", "sessionId"]);
      const idCol = findColumn(cols, ["id", "message_id", "messageID"]);
      const orderCol = findColumn(cols, ["time_created", "created_at", "timestamp", "time"]);
      const where = sidCol ? ` WHERE ${quoteIdent(sidCol)} = ?` : "";
      const order = orderCol ? ` ORDER BY ${quoteIdent(orderCol)} ASC` : " ORDER BY rowid ASC";
      const rows = querySafe(handle.db, `SELECT * FROM ${quoteIdent(messageTable)}${where}${order}`, sidCol ? [location.sessionId] : []);
      const partTable = lower.get("part") ?? lower.get("parts");
      const partCols = partTable ? tableColumns(handle.db, partTable) : [];
      const partMessageCol = findColumn(partCols, ["message_id", "messageID"]);
      const partOrderCol = findColumn(partCols, ["time_created", "created_at", "rowid"]);
      let count = 0;
      for (const rawRow of rows) {
        count += 1;
        const row = rowPayload(rawRow);
        const id = idCol ? rawRow[idCol] : undefined;
        let parts: AnyRecord[] = [];
        if (partTable && partMessageCol && id !== undefined && id !== null) {
          const pOrder = partOrderCol ? ` ORDER BY ${quoteIdent(partOrderCol)} ASC` : " ORDER BY rowid ASC";
          parts = querySafe(handle.db, `SELECT * FROM ${quoteIdent(partTable)} WHERE ${quoteIdent(partMessageCol)} = ?${pOrder}`, [id]).map(rowPayload);
        }
        const mapped = { ...row };
        if (parts.length > 0) {
          mapped.content = parts.map((part) => {
            const pType = typeof part.type === "string" ? part.type : "text";
            if (pType === "reasoning") return { type: "thinking", thinking: firstString(part.text) ?? "" };
            if (pType === "tool") {
              const state = asRecord(part.state);
              return { type: "tool_call", name: part.tool ?? part.name, input: state?.input ?? part.input ?? part.args };
            }
            return { type: "text", text: firstString(part.text) ?? "" };
          });
        }
        parseGenericRecord(mapped, count, parseTimestamp(mapped, 0), out);
      }
      return count;
    }
    if (location.backend === "goose") {
      const messageTable = lower.get("messages") ?? lower.get("message");
      if (!messageTable) return 0;
      const cols = tableColumns(handle.db, messageTable);
      const sidCol = findColumn(cols, ["session_id", "sessionId"]);
      const orderCol = findColumn(cols, ["timestamp", "created_at", "time_created", "rowid"]);
      const where = sidCol ? ` WHERE ${quoteIdent(sidCol)} = ?` : "";
      const order = orderCol ? ` ORDER BY ${quoteIdent(orderCol)} ASC` : " ORDER BY rowid ASC";
      const rows = querySafe(handle.db, `SELECT * FROM ${quoteIdent(messageTable)}${where}${order}`, sidCol ? [location.sessionId] : []);
      let count = 0;
      for (const rawRow of rows) {
        count += 1;
        const row = rowPayload(rawRow);
        if (typeof row.content === "string") {
          try {
            const parsed = JSON.parse(row.content);
            row.content = parsed;
          } catch {
            // plain text content
          }
        }
        parseGenericRecord(row, count, parseTimestamp(row, 0), out);
      }
      return count;
    }
    return 0;
  } catch {
    return 0;
  } finally {
    handle.close();
  }
}

interface ParsedPayload {
  events: StreamEvent[];
  rawLineCount: number;
  legacyRoot?: AnyRecord;
  legacyMessages?: AnyRecord[];
}

function parseMonolithicJson(backend: string, rootValue: unknown, fallbackTs: number): ParsedPayload {
  const rootRecord = asRecord(rootValue);
  const list = Array.isArray(rootValue)
    ? rootValue
    : rootRecord
      ? asArray(rootRecord.messages ?? rootRecord.history ?? rootRecord.conversation)
      : [];
  const out = new EventCollector(fallbackTs);
  let index = 0;
  for (const entry of list) {
    const obj = asRecord(entry);
    if (!obj) continue;
    index += 1;
    const ts = parseTimestamp(obj, fallbackTs);
    dispatchRecord(backend, obj, index, ts, out, { turnHasAssistantMessage: false });
  }
  return { events: out.events, rawLineCount: index, legacyRoot: rootRecord ?? { messages: [] }, legacyMessages: list.map((m) => asRecord(m) ?? {}) };
}

function dispatchRecord(
  backend: string,
  obj: AnyRecord,
  rawLine: number,
  ts: number,
  out: EventCollector,
  codexState: { turnHasAssistantMessage: boolean },
): void {
  switch (backend) {
    case "claude":
      parseClaudeRecord(obj, rawLine, ts, out);
      return;
    case "codex":
      parseCodexRecord(obj, rawLine, ts, out, codexState);
      return;
    case "pi":
      parsePiRecord(obj, rawLine, ts, out);
      return;
    case "dsh":
      parseDshRecord(obj, rawLine, ts, out);
      return;
    case "copilot":
      if (parseCopilotRecord(obj, rawLine, ts, out)) return;
      parseGenericRecord(obj, rawLine, ts, out);
      return;
    default:
      parseGenericRecord(obj, rawLine, ts, out);
      return;
  }
}

function readOpenCodeDir(location: CliTranscriptLocation, out: EventCollector): { count: number; messages: AnyRecord[]; files: string[] } {
  const entries = safeReaddir(location.path)
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => path.join(location.path, entry.name))
    .filter(isExistingFile);
  const loaded = entries.map((file) => {
    try {
      const parsed = asRecord(JSON.parse(fs.readFileSync(file, "utf8")));
      return parsed ? { file, obj: rowPayload(parsed), mtime: safeStat(file)?.mtimeMs ?? 0 } : null;
    } catch {
      return null;
    }
  }).filter((item): item is { file: string; obj: AnyRecord; mtime: number } => item !== null);
  loaded.sort((a, b) => {
    const at = asRecord(a.obj.time)?.created;
    const bt = asRecord(b.obj.time)?.created;
    if (typeof at === "number" && typeof bt === "number" && at !== bt) return at - bt;
    return a.mtime - b.mtime || a.file.localeCompare(b.file);
  });
  const dataDir = location.dataDir;
  loaded.forEach(({ obj }, index) => {
    const id = firstString(obj.id, obj.messageID);
    if (dataDir && id) {
      const partDir = path.join(dataDir, "storage", "part", id);
      const parts = safeReaddir(partDir)
        .filter((e) => e.isFile() && e.name.endsWith(".json"))
        .map((e) => path.join(partDir, e.name))
        .sort();
      const partObjs: AnyRecord[] = [];
      for (const partFile of parts) {
        try {
          const parsed = asRecord(JSON.parse(fs.readFileSync(partFile, "utf8")));
          if (parsed) partObjs.push(rowPayload(parsed));
        } catch {
          // skip malformed part
        }
      }
      if (partObjs.length > 0) {
        obj.content = partObjs.map((part) => {
          const pType = part.type;
          if (pType === "reasoning") return { type: "thinking", thinking: part.text };
          if (pType === "tool") return { type: "tool_call", name: part.tool, input: asRecord(part.state)?.input ?? part.input };
          return { type: "text", text: firstString(part.text) ?? "" };
        });
      }
    }
    parseGenericRecord(obj, index + 1, parseTimestamp(obj, safeStat(location.path)?.mtimeMs ?? Date.now()), out);
  });
  return { count: loaded.length, messages: loaded.map((item) => item.obj), files: loaded.map((item) => item.file) };
}

function parseLocationPayload(location: CliTranscriptLocation, maxBytes: number): { parsed: ParsedPayload; version: string | null; truncated: boolean; signature: string } {
  if (location.format === "sqlite") {
    const stat = fs.statSync(location.path);
    const out = new EventCollector(stat.mtimeMs);
    const count = readSqliteEvents(location, out);
    return {
      parsed: { events: out.events, rawLineCount: count },
      version: `${stat.mtimeMs}:${stat.size}`,
      truncated: false,
      signature: `${location.path}\0${stat.mtimeMs}\0${stat.size}\0${location.sessionId}`,
    };
  }
  if (location.format === "opencode-dir") {
    const out = new EventCollector(safeStat(location.path)?.mtimeMs ?? Date.now());
    const { count, messages } = readOpenCodeDir(location, out);
    const files = safeReaddir(location.path).filter((e) => e.isFile() && e.name.endsWith(".json")).map((e) => {
      const s = safeStat(path.join(location.path, e.name));
      return `${e.name}:${s?.mtimeMs ?? 0}:${s?.size ?? 0}`;
    }).sort().join("|");
    const stat = safeStat(location.path);
    return {
      parsed: { events: out.events, rawLineCount: count, legacyMessages: messages },
      version: `${stat?.mtimeMs ?? 0}:${count}:${files.length}`,
      truncated: false,
      signature: `${location.path}\0${stat?.mtimeMs ?? 0}\0${files}`,
    };
  }
  if (isPlainJsonlLocation(location)) {
    return parsePlainJsonlStream(location, maxBytes);
  }
  const stat = fs.statSync(location.path);
  const raw = readBoundedBuffer(location.path, maxBytes);
  const { text, truncated } = decodeFileBuffer(location.path, raw, maxBytes);
  const version = `${stat.mtimeMs}:${stat.size}`;
  const signature = `${location.path}\0${stat.mtimeMs}\0${stat.size}`;

  if (location.format === "json") {
    const root = JSON.parse(text) as unknown;
    const parsed = parseMonolithicJson(location.backend, root, stat.mtimeMs);
    return { parsed, version, truncated, signature };
  }

  const lines = splitPhysicalLines(text);
  const out = new EventCollector(stat.mtimeMs);
  const codexState = { turnHasAssistantMessage: false };
  const objects: AnyRecord[] = [];
  let parsedCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const rawLineText = lines[i]!.replace(/\r$/, "");
    if (!rawLineText.trim()) continue;
    let obj: AnyRecord | null = null;
    try {
      obj = asRecord(JSON.parse(rawLineText));
    } catch {
      obj = null;
    }
    if (!obj) continue;
    if (i === 0 && Array.isArray(obj.messages) && lines.filter((l) => l.trim()).length === 1) {
      const parsed = parseMonolithicJson(location.backend, obj, stat.mtimeMs);
      return { parsed, version, truncated, signature };
    }
    objects.push(obj);
    parsedCount += 1;
    dispatchRecord(location.backend, obj, i + 1, parseTimestamp(obj, stat.mtimeMs), out, codexState);
  }
  void parsedCount;
  return {
    parsed: { events: out.events, rawLineCount: lines.length },
    version,
    truncated,
    signature,
  };
}

function splitPhysicalLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

const JSONL_STREAM_CHUNK_BYTES = 64 * 1024;

/**
 * Streams a plain UTF-8 JSONL file in 64 KB chunks without loading the whole file
 * into memory. Preserves exact 1-based physical line numbering (including blank
 * lines) and decodes multi-byte characters split across chunk boundaries cleanly.
 * Returns the total number of physical lines processed.
 */
export function forEachJsonlLineSync(
  filePath: string,
  onLine: (line: string, lineNumber: number) => void,
  maxBytes: number = Number.POSITIVE_INFINITY,
): number {
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(JSONL_STREAM_CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    const byteLimit = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : Number.POSITIVE_INFINITY;
    let lineNumber = 0;
    let pending = "";
    let fileOffset = 0;
    let reachedEof = false;

    while (fileOffset < byteLimit) {
      const readLength = Math.min(buffer.length, byteLimit - fileOffset);
      const bytesRead = fs.readSync(fd, buffer, 0, readLength, fileOffset);
      if (bytesRead === 0) {
        reachedEof = true;
        break;
      }
      fileOffset += bytesRead;
      pending += decoder.write(buffer.subarray(0, bytesRead));
      let start = 0;
      let newlineIndex = pending.indexOf("\n", start);
      while (newlineIndex !== -1) {
        lineNumber += 1;
        const rawLine = pending.slice(start, newlineIndex);
        onLine(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine, lineNumber);
        start = newlineIndex + 1;
        newlineIndex = pending.indexOf("\n", start);
      }
      pending = pending.slice(start);
    }

    if (reachedEof) {
      const tail = pending + decoder.end();
      if (tail.length > 0) {
        lineNumber += 1;
        onLine(tail.endsWith("\r") ? tail.slice(0, -1) : tail, lineNumber);
      }
    }

    return lineNumber;
  } finally {
    fs.closeSync(fd);
  }
}

function isPlainJsonlLocation(location: CliTranscriptLocation): boolean {
  return location.format === "jsonl" && !location.compressed && !isZstdFile(location.path);
}

function parsePlainJsonlStream(location: CliTranscriptLocation, maxBytes: number) {
  const stat = fs.statSync(location.path);
  const version = `${stat.mtimeMs}:${stat.size}`;
  const signature = `${location.path}\0${stat.mtimeMs}\0${stat.size}`;
  const out = new EventCollector(stat.mtimeMs);
  const codexState = { turnHasAssistantMessage: false };
  let nonBlankCount = 0;
  let firstLineObj: AnyRecord | null = null;
  const rawLineCount = forEachJsonlLineSync(location.path, (rawLineText, lineNumber) => {
    if (!rawLineText.trim()) return;
    nonBlankCount += 1;
    let obj: AnyRecord | null = null;
    try {
      obj = asRecord(JSON.parse(rawLineText));
    } catch {
      obj = null;
    }
    if (!obj) return;
    if (lineNumber === 1) firstLineObj = obj;
    dispatchRecord(location.backend, obj, lineNumber, parseTimestamp(obj, stat.mtimeMs), out, codexState);
  }, maxBytes);

  if (firstLineObj && Array.isArray((firstLineObj as AnyRecord).messages) && nonBlankCount === 1) {
    return {
      parsed: parseMonolithicJson(location.backend, firstLineObj, stat.mtimeMs),
      version,
      truncated: stat.size > maxBytes,
      signature,
    };
  }

  return {
    parsed: { events: out.events, rawLineCount },
    version,
    truncated: stat.size > maxBytes,
    signature,
  };
}

function computeReadSummary(events: StreamEvent[], rawLineCount: number): Omit<CliTranscriptReadResult, "backend" | "path" | "version" | "capabilities" | "raw_line_count" | "truncated"> {
  let finalOutput: string | null = null;
  for (const event of events) {
    if (event.kind === "message" && event.text.trim()) finalOutput = event.text;
  }
  let firstErrorIndex = events.length;
  while (firstErrorIndex > 0 && events[firstErrorIndex - 1]!.kind === "error") {
    firstErrorIndex -= 1;
  }
  const hasTrailingError = firstErrorIndex < events.length && events.length > 0;
  const firstTrailingErrorLine = hasTrailingError
    ? (events[firstErrorIndex]!.raw_line ?? events[firstErrorIndex]!.seq)
    : null;
  const lastError = hasTrailingError
    ? (events[events.length - 1]!.text || events[events.length - 1]!.title)
    : null;

  const rewindPoints: RewindPoint[] = [];
  for (const event of events) {
    if (event.kind === "status" && event.title === "User prompt") {
      rewindPoints.push({
        seq: event.seq,
        raw_line: event.raw_line ?? event.seq,
        ts_ms: event.ts_ms,
        kind: "user",
        label: event.text.replace(/\s+/g, " ").trim().slice(0, 100) || "User prompt",
      });
    }
  }
  if (hasTrailingError && firstErrorIndex > 0) {
    const clean = events[firstErrorIndex - 1]!;
    const rawLine = clean.raw_line ?? clean.seq;
    if (!rewindPoints.some((point) => point.raw_line === rawLine)) {
      rewindPoints.push({
        seq: clean.seq,
        raw_line: rawLine,
        ts_ms: clean.ts_ms,
        kind: "clean",
        label: `Before error: ${clean.title}`.slice(0, 120),
      });
    }
  }

  const lastEvent = events[events.length - 1];
  const lastActivity = lastEvent
    ? `${lastEvent.title}${lastEvent.text.trim() ? `: ${lastEvent.text.replace(/\s+/g, " ").trim().slice(0, 140)}` : ""}`
    : "";
  void rawLineCount;
  return {
    events,
    final_output: finalOutput,
    last_error: lastError,
    has_trailing_error: hasTrailingError,
    first_trailing_error_line: firstTrailingErrorLine,
    last_activity: lastActivity,
    rewind_points: rewindPoints,
  };
}

export function transcriptInfoFromRead(read: CliTranscriptReadResult): TranscriptInfo {
  return {
    source: "cli",
    path: read.path,
    version: read.version,
    capabilities: { ...read.capabilities },
    raw_line_count: read.raw_line_count,
    has_trailing_error: read.has_trailing_error,
    first_trailing_error_line: read.first_trailing_error_line,
    rewind_points: read.rewind_points.map((point) => ({ ...point })),
  };
}

function looksLikeFilePath(value: string): boolean {
  return (
    value.includes("/") ||
    value.includes("\\") ||
    /\.(jsonl|json|zst|zstd)$/i.test(value)
  );
}

function isLocationObject(value: unknown): value is CliTranscriptLocation {
  return Boolean(
    value &&
    typeof value === "object" &&
    "format" in value &&
    "path" in value &&
    "sessionId" in value,
  );
}

function resolveLocationInput(
  backendOrLocationOrOptions: string | CliTranscriptLocation | (ReadCliTranscriptOptions & { backend: string; session_id?: string }),
  sessionIdOrOptions?: string | ReadCliTranscriptOptions,
  maybeOptions?: ReadCliTranscriptOptions,
): CliTranscriptLocation {
  let backend: string;
  let sessionId: string;
  let options: ReadCliTranscriptOptions;

  if (typeof backendOrLocationOrOptions === "object" && "format" in backendOrLocationOrOptions && "path" in backendOrLocationOrOptions && "sessionId" in backendOrLocationOrOptions) {
    const loc = backendOrLocationOrOptions as CliTranscriptLocation;
    const extra = (sessionIdOrOptions && typeof sessionIdOrOptions === "object" ? sessionIdOrOptions : maybeOptions) ?? {};
    const locCaps = capsForFile(loc.backend, loc.path, loc.format);
    return { ...loc, capabilities: locCaps };
  }

  if (typeof backendOrLocationOrOptions === "object") {
    options = backendOrLocationOrOptions as ReadCliTranscriptOptions;
    backend = options.backend ?? "";
    sessionId = options.sessionId ?? options.session_id ?? "";
  } else if (typeof sessionIdOrOptions === "string") {
    backend = backendOrLocationOrOptions;
    sessionId = sessionIdOrOptions;
    options = maybeOptions ?? {};
  } else {
    backend = backendOrLocationOrOptions;
    options = sessionIdOrOptions ?? {};
    sessionId = options.sessionId ?? options.session_id ?? "";
  }

  if (
    typeof backendOrLocationOrOptions === "string" &&
    looksLikeFilePath(backendOrLocationOrOptions) &&
    typeof sessionIdOrOptions !== "string"
  ) {
    options = { ...options, filePath: backendOrLocationOrOptions };
    if (options.backend) backend = options.backend;
  }

  const directPath = options.filePath ?? options.path;
  if (directPath) {
    const format = options.format ?? (directPath.endsWith(".json") && !directPath.endsWith(".jsonl") ? "json" : "jsonl");
    return makeLocation(backend, sessionId || "session", directPath, format);
  }
  assertValidSessionId(sessionId);
  const located = locateCliTranscript(backend, sessionId, options);
  if (!located) throw new Error(`Native transcript not found for ${backend} session '${sessionId}'.`);
  return located;
}

export function readCliTranscript(
  backendOrLocation: string | CliTranscriptLocation | (ReadCliTranscriptOptions & { backend: string }),
  sessionIdOrOptions?: string | ReadCliTranscriptOptions,
  maybeOptions?: ReadCliTranscriptOptions,
): CliTranscriptReadResult {
  const location = resolveLocationInput(backendOrLocation, sessionIdOrOptions, maybeOptions);
  const opts = (sessionIdOrOptions && typeof sessionIdOrOptions === "object" ? sessionIdOrOptions : maybeOptions) ?? {};
  const defaultMaxBytes = isPlainJsonlLocation(location) ? MAX_STREAMED_JSONL_BYTES : MAX_TRANSCRIPT_BYTES;
  const maxBytes = Math.max(1024, opts.maxBytes ?? defaultMaxBytes);
  const stat = safeStat(location.path);
  const statVersion = stat ? `${stat.mtimeMs}:${stat.size}` : null;
  const fastKey = location.format === "sqlite"
    ? `${location.path}\0${stat?.mtimeMs ?? 0}\0${stat?.size ?? 0}\0${location.sessionId}`
    : location.format === "opencode-dir"
      ? null
      : `${location.path}\0${stat?.mtimeMs ?? 0}\0${stat?.size ?? 0}`;
  if (fastKey) {
    const cached = transcriptCache.get(fastKey);
    if (cached) {
      transcriptCache.delete(fastKey);
      transcriptCache.set(fastKey, cached);
      return { ...cached, events: cached.events.map((e) => ({ ...e })), rewind_points: cached.rewind_points.map((p) => ({ ...p })) };
    }
  }
  const probed = parseLocationPayload(location, maxBytes);
  const signature = fastKey ?? probed.signature;
  const cached = transcriptCache.get(signature);
  if (cached) {
    return { ...cached, events: cached.events.map((e) => ({ ...e })), rewind_points: cached.rewind_points.map((p) => ({ ...p })) };
  }
  const summary = computeReadSummary(probed.parsed.events, probed.parsed.rawLineCount);
  const result: CliTranscriptReadResult = {
    backend: location.backend,
    path: location.path,
    version: location.format === "jsonl" || location.format === "json" || location.format === "sqlite" ? statVersion : probed.version,
    capabilities: { ...location.capabilities },
    raw_line_count: probed.parsed.rawLineCount,
    truncated: probed.truncated,
    ...summary,
  };
  cachePut(signature, result);
  return { ...result, events: result.events.map((e) => ({ ...e })), rewind_points: result.rewind_points.map((p) => ({ ...p })) };
}

// ---------------------------------------------------------------------------
// Rewind + Fork
// ---------------------------------------------------------------------------

function minHeaderLinesFor(backend: string, format: TranscriptFormat): number {
  void backend;
  void format;
  return 1;
}

function resolveKeepCount(
  read: CliTranscriptReadResult,
  rawLinesLength: number,
  modeInput: RewindMode | undefined,
  toLine: number | undefined,
  toSeq: number | undefined,
  dropTurnsInput: number | undefined,
): { keep: number; mode: RewindMode } {
  const mode: RewindMode = modeInput ?? (read.has_trailing_error ? "before_error" : "drop_last_turns");
  const minHeader = minHeaderLinesFor(read.backend, "jsonl");
  const count = read.raw_line_count;
  let keep: number;
  if (mode === "before_error") {
    if (!read.has_trailing_error || read.first_trailing_error_line === null) {
      throw new Error("Transcript has no trailing error to rewind before.");
    }
    keep = read.first_trailing_error_line - 1;
  } else if (mode === "to_line") {
    if (typeof toLine !== "number" || !Number.isInteger(toLine)) throw new Error("'to_line' must be an integer.");
    if (toLine < minHeader || toLine >= count) {
      throw new Error(`'to_line' must be >= ${minHeader} and < ${count}.`);
    }
    keep = toLine;
  } else if (mode === "to_seq") {
    if (typeof toSeq !== "number" || !Number.isInteger(toSeq) || toSeq < 1) throw new Error("'to_seq' must be a positive integer.");
    const target = read.events.find((event) => event.seq === toSeq);
    if (!target || target.raw_line === undefined) throw new Error(`Event seq ${toSeq} was not found in the native transcript.`);
    keep = target.raw_line;
  } else if (mode === "drop_last_turns") {
    const dropTurns = dropTurnsInput ?? 1;
    if (!Number.isInteger(dropTurns) || dropTurns < 1) throw new Error("'drop_turns' must be >= 1.");
    const prompts = read.events.filter((event) => event.kind === "status" && event.title === "User prompt");
    if (prompts.length < dropTurns) throw new Error(`Transcript only has ${prompts.length} user turn(s).`);
    const targetPrompt = prompts[prompts.length - dropTurns]!;
    keep = (targetPrompt.raw_line ?? targetPrompt.seq) - 1;
  } else {
    throw new Error(`Unsupported rewind mode: ${String(mode)}`);
  }
  if (keep < minHeader) {
    throw new Error(`Refusing rewind that would remove the session header (would keep ${keep} lines).`);
  }
  if (keep > count) keep = count;
  void rawLinesLength;
  return { keep, mode };
}

function createBackup(fileOrDir: string, backend: string, sessionId: string, backupDir?: string): string {
  const safeDir = backupDir || path.join(path.dirname(fileOrDir), ".transcript-backups");
  fs.mkdirSync(safeDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(safeDir, 0o700);
  } catch {
    // ignore
  }
  let stamp = Date.now();
  let backupPath = path.join(safeDir, `${backend}-${sessionId}-${stamp}.bak`);
  while (fs.existsSync(backupPath)) {
    stamp += 1;
    backupPath = path.join(safeDir, `${backend}-${sessionId}-${stamp}.bak`);
  }
  const stat = safeStat(fileOrDir);
  if (stat?.isDirectory()) {
    fs.cpSync(fileOrDir, backupPath, { recursive: true });
  } else {
    fs.copyFileSync(fileOrDir, backupPath);
    try {
      fs.chmodSync(backupPath, 0o600);
    } catch {
      // ignore
    }
  }
  return backupPath;
}

function rewriteLegacyJsonText(text: string, keep: number, sessionId: string): string {
  const rootValue = JSON.parse(text) as unknown;
  const root = asRecord(rootValue) ?? { messages: rootValue };
  const messages = asArray(root.messages);
  const sliced = messages.slice(0, keep).map((entry) => {
    const rec = asRecord(entry);
    if (!rec) return entry;
    const next = { ...rec };
    if (next.sessionId !== undefined) next.sessionId = sessionId;
    return next;
  });
  return `${JSON.stringify({ ...root, sessionId: root.sessionId !== undefined ? sessionId : root.sessionId, messages: sliced }, null, 2)}\n`;
}

export function rewindCliSession(
  backendOrOptions: string | CliTranscriptLocation | (RewindCliSessionOptions & { backend: string; session_id?: string; sessionId?: string }),
  sessionIdInput?: string | RewindCliSessionOptions,
  optionsInput: RewindCliSessionOptions = {},
): RewindCliSessionResult {
  let backend: string;
  let sessionId: string;
  let options: RewindCliSessionOptions & { backend?: string; session_id?: string; sessionId?: string };
  let location: CliTranscriptLocation | null = null;
  if (isLocationObject(backendOrOptions)) {
    location = backendOrOptions;
    options = (sessionIdInput && typeof sessionIdInput === "object" ? sessionIdInput : optionsInput) ?? {};
    backend = options.backend ?? location.backend;
    sessionId = options.session_id ?? options.sessionId ?? location.sessionId;
  } else if (typeof backendOrOptions === "object") {
    options = backendOrOptions;
    backend = backendOrOptions.backend;
    sessionId = options.sessionId ?? options.session_id ?? (typeof sessionIdInput === "string" ? sessionIdInput : "") ?? "";
  } else {
    backend = backendOrOptions;
    sessionId = typeof sessionIdInput === "string" ? sessionIdInput : "";
    options = typeof sessionIdInput === "object" && sessionIdInput ? sessionIdInput : optionsInput;
  }
  assertValidSessionId(sessionId);
  const directPath = options.filePath;
  location = location ?? (directPath
    ? makeLocation(backend, sessionId, directPath, directPath.endsWith(".json") ? "json" : "jsonl")
    : locateCliTranscript(backend, sessionId, options));
  if (!location) throw new Error(`Native transcript not found for ${backend} session '${sessionId}'.`);
  if (!location.capabilities.rewind) {
    throw new Error(`Rewind is not supported for ${backend} transcript at '${location.path}'.`);
  }

  if (location.format === "sqlite") {
    throw new Error("SQLite-backed transcripts are read-only and cannot be rewound.");
  }

  const maxBytes = Math.max(1024, options.maxBytes ?? MAX_TRANSCRIPT_BYTES);
  const read = readCliTranscript(location, options);
  const toLine = options.to_line ?? options.toLine;
  const toSeq = options.to_seq ?? options.toSeq;
  const dropTurns = options.drop_turns ?? options.dropTurns;
  const backupDir = options.backupDir ?? options.backup_dir;

  if (location.format === "json") {
    const { keep } = resolveKeepCount(read, read.raw_line_count, options.mode, toLine, toSeq, dropTurns);
    const originalText = readBoundedBuffer(location.path, maxBytes).toString("utf8");
    const rootValue = JSON.parse(originalText) as unknown;
    const total = Array.isArray(rootValue) ? rootValue.length : asArray(asRecord(rootValue)?.messages).length;
    const linesAfter = Math.min(keep, total);
    if (linesAfter < minHeaderLinesFor(backend, "json")) {
      throw new Error("Refusing rewind that would remove the session header.");
    }
    const backupPath = createBackup(location.path, backend, sessionId, backupDir);
    const rewritten = rewriteLegacyJsonText(originalText, linesAfter, sessionId);
    atomicWriteData(location.path, rewritten);
    invalidateTranscriptCache(location.path);
    const afterRead = readCliTranscript(location, options);
    return {
      ok: true,
      backend,
      session_id: sessionId,
      path: location.path,
      backup_path: backupPath,
      lines_before: total,
      lines_after: afterRead.raw_line_count,
      removed_lines: total - afterRead.raw_line_count,
      transcript: transcriptInfoFromRead(afterRead),
      final_output: afterRead.final_output,
      last_error: afterRead.last_error,
      has_trailing_error: afterRead.has_trailing_error,
      last_activity: afterRead.last_activity,
    };
  }

  if (location.format === "opencode-dir") {
    const { keep } = resolveKeepCount(read, read.raw_line_count, options.mode, toLine, toSeq, dropTurns);
    const { files } = readOpenCodeDir(location, new EventCollector(Date.now()));
    const linesAfter = Math.min(keep, files.length);
    if (linesAfter < 1) throw new Error("Refusing rewind that would remove the session header.");
    const backupPath = createBackup(location.path, backend, sessionId, backupDir);
    for (const file of files.slice(linesAfter)) {
      fs.rmSync(file, { force: true });
    }
    invalidateTranscriptCache(location.path);
    const afterRead = readCliTranscript(location, options);
    return {
      ok: true,
      backend,
      session_id: sessionId,
      path: location.path,
      backup_path: backupPath,
      lines_before: files.length,
      lines_after: afterRead.raw_line_count,
      removed_lines: files.length - afterRead.raw_line_count,
      transcript: transcriptInfoFromRead(afterRead),
      final_output: afterRead.final_output,
      last_error: afterRead.last_error,
      has_trailing_error: afterRead.has_trailing_error,
      last_activity: afterRead.last_activity,
    };
  }

  // Raw JSONL / compressed JSONL path (preserve exact physical lines 1..keep).
  const raw = readBoundedBuffer(location.path, maxBytes);
  const { text } = decodeFileBuffer(location.path, raw, maxBytes);
  const physicalLines = splitPhysicalLines(text);
  const { keep } = resolveKeepCount(read, physicalLines.length, options.mode, toLine, toSeq, dropTurns);
  const keepCount = Math.min(keep, physicalLines.length);
  if (keepCount < minHeaderLinesFor(backend, "jsonl")) {
    throw new Error("Refusing rewind that would remove the session header.");
  }
  const backupPath = createBackup(location.path, backend, sessionId, backupDir);
  const keptText = keepCount > 0 ? `${physicalLines.slice(0, keepCount).join("\n")}\n` : "";
  atomicWriteData(location.path, encodeFileContent(location.path, keptText));
  invalidateTranscriptCache(location.path);
  const afterRead = readCliTranscript(location, options);
  return {
    ok: true,
    backend,
    session_id: sessionId,
    path: location.path,
    backup_path: backupPath,
    lines_before: physicalLines.length,
    lines_after: afterRead.raw_line_count,
    removed_lines: physicalLines.length - afterRead.raw_line_count,
    transcript: transcriptInfoFromRead(afterRead),
    final_output: afterRead.final_output,
    last_error: afterRead.last_error,
    has_trailing_error: afterRead.has_trailing_error,
    last_activity: afterRead.last_activity,
  };
}

function isoStampForFilename(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function replaceTopLevelIds(obj: AnyRecord, oldSid: string, newSid: string, fields: string[]): AnyRecord {
  const next = { ...obj };
  for (const field of fields) {
    if (next[field] !== undefined) next[field] = newSid;
  }
  void oldSid;
  return next;
}

function transformJsonlForFork(
  text: string,
  backend: string,
  oldSid: string,
  newSid: string,
  keepLines: number | null,
  sourcePath: string,
): string {
  const lines = splitPhysicalLines(text);
  const selected = keepLines === null ? lines : lines.slice(0, keepLines);
  const out: string[] = [];
  for (let index = 0; index < selected.length; index += 1) {
    const line = selected[index]!.replace(/\r$/, "");
    if (!line.trim()) {
      out.push(line);
      continue;
    }
    let obj: AnyRecord | null = null;
    try {
      obj = asRecord(JSON.parse(line));
    } catch {
      obj = null;
    }
    if (!obj) {
      out.push(line);
      continue;
    }
    let next = obj;
    if (backend === "claude") {
      if (next.sessionId !== undefined || obj.session_id !== undefined) next = replaceTopLevelIds(next, oldSid, newSid, ["sessionId", "session_id"]);
    } else if (backend === "codex") {
      if (next.type === "session_meta") {
        const payload = asRecord(next.payload);
        if (payload) next = { ...next, payload: { ...payload, ...(payload.id !== undefined ? { id: newSid } : {}), ...(payload.session_id !== undefined ? { session_id: newSid } : {}) } };
      }
    } else if (backend === "pi") {
      if (index === 0 && next.type === "session") {
        next = { ...next, id: newSid, parentSession: sourcePath };
      }
    } else if (backend === "dsh") {
      if (index === 0 && (next.type === "session" || next.id !== undefined || next.sessionId !== undefined)) {
        const nativeId = newSid.startsWith("session-") ? newSid : `session-${newSid}`;
        next = {
          ...next,
          type: "session",
          id: nativeId,
          ...(next.sessionId !== undefined ? { sessionId: nativeId } : {}),
          ...(next.session_id !== undefined ? { session_id: nativeId } : {}),
        };
      }
    } else if (backend === "copilot") {
      if (next.type === "session.start") {
        const data = asRecord(next.data);
        if (data && data.sessionId !== undefined) next = { ...next, data: { ...data, sessionId: newSid } };
      }
      if (next.sessionId !== undefined) next = { ...next, sessionId: newSid };
    } else if (backend === "gemini" || backend === "qwen" || backend === "kimi" || backend === "droid" || backend === "cursor" || backend === "goose") {
      next = replaceTopLevelIds(next, oldSid, newSid, ["sessionId", "session_id"]);
    }
    out.push(JSON.stringify(next));
  }
  return out.length > 0 ? `${out.join("\n")}\n` : "";
}

function dshBareSid(sessionId: string): string {
  return sessionId.startsWith("session-") ? sessionId.slice("session-".length) : sessionId;
}

function computeForkTargetPath(location: CliTranscriptLocation, bareUuid: string, nativeNewId: string): string {
  const { backend, path: sourcePath, format } = location;
  const ext = isZstdFile(sourcePath) ? (sourcePath.endsWith(".zstd") ? ".jsonl.zstd" : ".jsonl.zst") : ".jsonl";
  const dir = path.dirname(sourcePath);
  const stamp = isoStampForFilename();

  switch (backend) {
    case "claude":
      return path.join(dir, `${nativeNewId}.jsonl`);
    case "codex":
      return path.join(dir, `rollout-${stamp}-${bareUuid}.jsonl${ext.endsWith(".zst") ? ".zst" : ""}`);
    case "pi":
      return path.join(dir, `${stamp}_${bareUuid}.jsonl`);
    case "dsh": {
      const parentName = path.basename(dir);
      const containerParent = parentName === `session-${dshBareSid(location.sessionId)}` || parentName.startsWith("session-")
        ? path.dirname(dir)
        : dir;
      return path.join(containerParent, `session-${bareUuid}`, `session.v4${ext}`);
    }
    case "copilot": {
      if (path.basename(sourcePath) === "events.jsonl" && path.basename(path.dirname(dir)) === "session-state") {
        return path.join(path.dirname(dir), nativeNewId, "events.jsonl");
      }
      return path.join(dir, "session-state", nativeNewId, "events.jsonl");
    }
    case "gemini":
    case "qwen": {
      const suffix = format === "json" || sourcePath.endsWith(".json") && !sourcePath.endsWith(".jsonl") ? ".json" : ".jsonl";
      return path.join(dir, `session-${stamp}-${bareUuid}${suffix}`);
    }
    case "opencode":
      return path.join(path.dirname(sourcePath), nativeNewId);
    case "kimi": {
      const norm = sourcePath.replace(/\\/g, "/");
      const marker = "/agents/main/wire.jsonl";
      let sessionDir: string;
      if (norm.endsWith(marker)) {
        sessionDir = path.dirname(path.dirname(path.dirname(sourcePath)));
      } else {
        sessionDir = dir;
      }
      const groupDir = path.dirname(sessionDir);
      const relFile = path.relative(sessionDir, sourcePath);
      return path.join(groupDir, bareUuid, relFile);
    }
    default:
      return path.join(dir, `${bareUuid}.jsonl`);
  }
}

export function forkCliSession(
  backendOrOptions: string | CliTranscriptLocation | (ForkCliSessionOptions & { backend: string; session_id?: string; sessionId?: string }),
  sessionIdInput?: string | ForkCliSessionOptions,
  optionsInput: ForkCliSessionOptions = {},
): ForkCliSessionResult {
  let backend: string;
  let sessionId: string;
  let options: ForkCliSessionOptions & { backend?: string; session_id?: string; sessionId?: string };
  let location: CliTranscriptLocation | null = null;
  if (isLocationObject(backendOrOptions)) {
    location = backendOrOptions;
    options = (sessionIdInput && typeof sessionIdInput === "object" ? sessionIdInput : optionsInput) ?? {};
    backend = options.backend ?? location.backend;
    sessionId = options.session_id ?? options.sessionId ?? location.sessionId;
  } else if (typeof backendOrOptions === "object") {
    options = backendOrOptions;
    backend = backendOrOptions.backend;
    sessionId = options.sessionId ?? options.session_id ?? (typeof sessionIdInput === "string" ? sessionIdInput : "") ?? "";
  } else {
    backend = backendOrOptions;
    sessionId = typeof sessionIdInput === "string" ? sessionIdInput : "";
    options = typeof sessionIdInput === "object" && sessionIdInput ? sessionIdInput : optionsInput;
  }
  assertValidSessionId(sessionId);
  const directPath = options.filePath;
  location = location ?? (directPath
    ? makeLocation(backend, sessionId, directPath, directPath.endsWith(".json") && !directPath.endsWith(".jsonl") ? "json" : "jsonl")
    : locateCliTranscript(backend, sessionId, options));
  if (!location) throw new Error(`Native transcript not found for ${backend} session '${sessionId}'.`);
  const currentCaps = capsForFile(backend, location.path, location.format);
  if (!currentCaps.fork) {
    throw new Error(`Fork is not supported for ${backend} transcript at '${location.path}'.`);
  }

  const maxBytes = Math.max(1024, options.maxBytes ?? MAX_TRANSCRIPT_BYTES);
  const read = readCliTranscript(location, options);
  let keepLines: number | null = null;
  if (options.before_error === true) {
    if (!read.has_trailing_error || read.first_trailing_error_line === null) {
      throw new Error("Cannot slice before_error: transcript has no trailing error.");
    }
    keepLines = read.first_trailing_error_line - 1;
  } else if (options.to_line !== undefined || options.toLine !== undefined) {
    keepLines = options.to_line ?? options.toLine ?? null;
  } else if (options.to_seq !== undefined || options.toSeq !== undefined) {
    const toSeq = options.to_seq ?? options.toSeq!;
    const event = read.events.find((item) => item.seq === toSeq);
    if (!event || event.raw_line === undefined) throw new Error(`Event seq ${toSeq} was not found in the native transcript.`);
    keepLines = event.raw_line;
  }
  if (keepLines !== null) {
    if (!Number.isInteger(keepLines) || keepLines < 1) throw new Error("Fork slice must preserve at least 1 line.");
    keepLines = Math.min(keepLines, read.raw_line_count);
  }

  const uuid = randomUUID();
  const bareUuid = dshBareSid(uuid);
  const nativeNewId = backend === "dsh" ? `session-${bareUuid}` : uuid;
  const targetPath = computeForkTargetPath(location, bareUuid, nativeNewId);
  if (isExistingFile(targetPath)) throw new Error(`Fork target unexpectedly already exists: ${targetPath}`);

  if (location.format === "opencode-dir") {
    fs.mkdirSync(targetPath, { recursive: false, mode: 0o700 });
    const { files } = readOpenCodeDir(location, new EventCollector(Date.now()));
    const selected = keepLines === null ? files : files.slice(0, keepLines);
    selected.forEach((file, idx) => {
      const rawObj = asRecord(JSON.parse(fs.readFileSync(file, "utf8"))) ?? {};
      const next = replaceTopLevelIds(rawObj, sessionId, nativeNewId, ["sessionID", "session_id", "sessionId"]);
      if (next.id !== undefined) next.id = `fork_${randomUUID().replace(/-/g, "").slice(0, 20)}_${idx}`;
      atomicWriteData(path.join(targetPath, path.basename(file)), `${JSON.stringify(next, null, 2)}\n`);
    });
    invalidateTranscriptCache(targetPath);
    const newLocation = makeLocation(backend, nativeNewId, targetPath, "opencode-dir", { dataDir: location.dataDir });
    const afterRead = readCliTranscript(newLocation, options);
    return {
      ok: true,
      backend,
      source_session_id: sessionId,
      new_session_id: nativeNewId,
      path: targetPath,
      source_path: location.path,
      lines_copied: afterRead.raw_line_count,
      transcript: transcriptInfoFromRead(afterRead),
    };
  }

  const raw = readBoundedBuffer(location.path, maxBytes);
  const { text } = decodeFileBuffer(location.path, raw, maxBytes);

  if (location.format === "json") {
    const rootValue = JSON.parse(text) as unknown;
    const root = asRecord(rootValue) ?? { messages: [] };
    const messages = asArray(root.messages);
    const sliced = keepLines === null ? messages : messages.slice(0, keepLines);
    const nextRoot = {
      ...root,
      ...(root.sessionId !== undefined ? { sessionId: nativeNewId } : {}),
      messages: sliced.map((entry) => {
        const rec = asRecord(entry);
        return rec ? replaceTopLevelIds(rec, sessionId, nativeNewId, ["sessionId", "session_id"]) : entry;
      }),
    };
    atomicWriteData(targetPath, `${JSON.stringify(nextRoot, null, 2)}\n`);
  } else {
    const rewritten = transformJsonlForFork(text, backend, sessionId, nativeNewId, keepLines, location.path);
    atomicWriteData(targetPath, encodeFileContent(targetPath, rewritten));
  }

  // Copilot keeps workspace metadata beside events.jsonl.
  if (backend === "copilot") {
    const sourceWorkspace = path.join(path.dirname(location.path), "workspace.yaml");
    if (isExistingFile(sourceWorkspace)) {
      let yaml = fs.readFileSync(sourceWorkspace, "utf8");
      yaml = yaml.replace(/^(\s*id\s*:\s*).*$/m, `$1${nativeNewId}`);
      atomicWriteData(path.join(path.dirname(targetPath), "workspace.yaml"), yaml);
    }
  }

  const newFormat: TranscriptFormat = targetPath.endsWith(".json") && !targetPath.endsWith(".jsonl") ? "json" : "jsonl";
  const newLocation = makeLocation(backend, nativeNewId, targetPath, newFormat);
  invalidateTranscriptCache(targetPath);
  const afterRead = readCliTranscript(newLocation, options);
  const linesBefore = read.raw_line_count;
  const expectedCopied = keepLines === null ? linesBefore : keepLines;
  return {
    ok: true,
    backend,
    source_session_id: sessionId,
    new_session_id: nativeNewId,
    path: targetPath,
    source_path: location.path,
    lines_copied: location.format === "json" ? afterRead.raw_line_count : expectedCopied,
    transcript: transcriptInfoFromRead(afterRead),
  };
}

// ---------------------------------------------------------------------------
// Native session deletion
// ---------------------------------------------------------------------------

export interface DeleteCliSessionOptions extends TranscriptLocateOptions {
  backend?: string;
  session_id?: string;
  sessionId?: string;
}

export interface DeleteCliSessionResult {
  ok: true;
  backend: string;
  session_id: string;
  cli_deleted: boolean;
  deleted_paths: string[];
  warnings?: string[];
}

function removeFileIfPresent(targetPath: string, out: string[]): void {
  try {
    const lst = fs.lstatSync(targetPath);
    if (lst.isDirectory() && !lst.isSymbolicLink()) return;
  } catch {
    return;
  }
  fs.rmSync(targetPath, { force: true });
  if (!out.includes(targetPath)) out.push(targetPath);
}

/**
 * Recursively remove a per-session directory ONLY after verifying its basename
 * explicitly matches an expected session directory name (never a parent
 * container like `projects/`, `sessions/`, `session-state/`, or `chats/`).
 */
const SHARED_INFRA_DIR_NAMES = new Set([
  "session-state",
  "session-operation-locks",
  "sessions",
  "archived_sessions",
  "projects",
  "chats",
  "agent-transcripts",
  "session-env",
  "file-history",
  "rewind-snapshots",
  "session_projcache",
  "storages",
  "sqlite",
  "thread-writer-locks",
  "storage",
]);

function removeSessionDirGuarded(
  dirPath: string,
  allowedBasenames: readonly string[],
  out: string[],
): boolean {
  const resolved = path.resolve(dirPath);
  const base = path.basename(resolved);
  if (base.startsWith(".") || SHARED_INFRA_DIR_NAMES.has(base)) return false;
  if (!allowedBasenames.includes(base)) return false;
  const parent = path.dirname(resolved);
  if (!parent || parent === resolved) return false;
  try {
    const lst = fs.lstatSync(resolved);
    if (lst.isSymbolicLink()) {
      fs.unlinkSync(resolved);
      if (!out.includes(resolved)) out.push(resolved);
      return true;
    }
    if (!lst.isDirectory()) return false;
  } catch {
    return false;
  }
  fs.rmSync(resolved, { recursive: true, force: true });
  if (!out.includes(resolved)) out.push(resolved);
  return true;
}

interface SqliteWritableDb {
  exec: (sql: string) => void;
  prepare: (sql: string) => {
    run: (...args: unknown[]) => { changes?: number | bigint };
    all: (...args: unknown[]) => unknown[];
  };
  close: () => void;
}

function openSqliteReadWrite(dbPath: string): SqliteWritableDb | null {
  try {
    const mod = requireBuiltin("node:sqlite") as {
      DatabaseSync?: new (path: string, options?: Record<string, unknown>) => SqliteWritableDb;
    };
    if (!mod.DatabaseSync) return null;
    return new mod.DatabaseSync(dbPath, { readOnly: false });
  } catch {
    return null;
  }
}

function formatCompanionSqliteWarning(dbPath: string, error: unknown): string {
  const msg = errorMessageText(error);
  const concise = msg.length > 200 ? `${msg.slice(0, 197)}...` : msg;
  return `SQLite cleanup skipped for ${dbPath}: ${concise}`;
}

function errorMessageText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withCompanionSqliteDb(
  dbPath: string,
  warnings: string[],
  deletedPaths: string[],
  fn: (db: SqliteWritableDb) => number,
): void {
  if (!isExistingFile(dbPath)) return;
  const db = openSqliteReadWrite(dbPath);
  if (!db) {
    warnings.push(`SQLite cleanup skipped for ${dbPath}: cannot open database (node:sqlite unavailable or locked)`);
    return;
  }
  let totalChanges = 0;
  let committed = false;
  try {
    db.exec("PRAGMA busy_timeout = 3000;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("BEGIN");
    try {
      totalChanges = fn(db);
      db.exec("COMMIT");
      committed = true;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  } catch (error) {
    warnings.push(formatCompanionSqliteWarning(dbPath, error));
  } finally {
    try {
      db.close();
    } catch {
      // ignore close failure
    }
  }
  if (committed && totalChanges > 0 && !deletedPaths.includes(dbPath)) {
    deletedPaths.push(dbPath);
  }
}

function makeTableHelper(db: SqliteWritableDb) {
  const names = tableNamesStrict(db);
  const lower = new Map(names.map((name) => [name.toLowerCase(), name]));
  const colsCache = new Map<string, string[]>();
  const findTable = (table: string): string | null => lower.get(table.toLowerCase()) ?? null;
  const findCols = (table: string | null): string[] => {
    if (!table) return [];
    const cached = colsCache.get(table);
    if (cached) return cached;
    const cols = tableColumnsStrict(db, table);
    colsCache.set(table, cols);
    return cols;
  };
  const hasCol = (table: string | null, col: string): boolean =>
    Boolean(table && findCols(table).some((c) => c.toLowerCase() === col.toLowerCase()));
  const runDelete = (sql: string, params: unknown[]): number => {
    const res = db.prepare(sql).run(...params);
    return Number(res?.changes ?? 0);
  };
  const deleteWhereCol = (table: string, col: string, value: unknown): number => {
    const t = findTable(table);
    if (!hasCol(t, col)) return 0;
    return runDelete(`DELETE FROM ${quoteIdent(t!)} WHERE ${quoteIdent(col)} = ?`, [value]);
  };
  return { findTable, findCols, hasCol, runDelete, deleteWhereCol };
}

function deleteSqliteSessionRows(backend: string, dbPath: string, sessionId: string): number {
  const db = openSqliteReadWrite(dbPath);
  if (!db) {
    throw new Error(`Cannot open SQLite database for ${backend} session deletion (node:sqlite unavailable): ${dbPath}`);
  }
  let totalChanges = 0;
  try {
    db.exec("PRAGMA busy_timeout = 3000;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("BEGIN");
    try {
      const names = tableNamesStrict(db);
      const lower = new Map(names.map((name) => [name.toLowerCase(), name]));
      const runDelete = (sql: string, params: unknown[]): number => {
        const res = db.prepare(sql).run(...params);
        return Number(res?.changes ?? 0);
      };

      if (backend === "opencode") {
        const messageTable = lower.get("message") ?? lower.get("messages");
        const partTable = lower.get("part") ?? lower.get("parts");
        const sessionTable = lower.get("session") ?? lower.get("sessions");

        const messageCols = messageTable ? tableColumnsStrict(db, messageTable) : [];
        const messageSidCol = findColumn(messageCols, ["session_id", "sessionID", "sessionId"]);
        const messageIdCol = findColumn(messageCols, ["id", "message_id", "messageID"]);

        if (partTable) {
          const partCols = tableColumnsStrict(db, partTable);
          const partSidCol = findColumn(partCols, ["session_id", "sessionID", "sessionId"]);
          const partMessageCol = findColumn(partCols, ["message_id", "messageID"]);
          if (partMessageCol && messageTable && messageIdCol && messageSidCol) {
            totalChanges += runDelete(
              `DELETE FROM ${quoteIdent(partTable)} WHERE ${quoteIdent(partMessageCol)} IN (SELECT ${quoteIdent(messageIdCol)} FROM ${quoteIdent(messageTable)} WHERE ${quoteIdent(messageSidCol)} = ?)`,
              [sessionId],
            );
          }
          if (partSidCol) {
            totalChanges += runDelete(
              `DELETE FROM ${quoteIdent(partTable)} WHERE ${quoteIdent(partSidCol)} = ?`,
              [sessionId],
            );
          }
        }
        if (messageTable && messageSidCol) {
          totalChanges += runDelete(
            `DELETE FROM ${quoteIdent(messageTable)} WHERE ${quoteIdent(messageSidCol)} = ?`,
            [sessionId],
          );
        }
        for (const auxName of ["todo", "session_share", "permission"]) {
          const auxTable = lower.get(auxName);
          if (!auxTable) continue;
          const auxCols = tableColumnsStrict(db, auxTable);
          const auxSidCol = findColumn(auxCols, ["session_id", "sessionID", "sessionId"]);
          if (auxSidCol) {
            totalChanges += runDelete(
              `DELETE FROM ${quoteIdent(auxTable)} WHERE ${quoteIdent(auxSidCol)} = ?`,
              [sessionId],
            );
          }
        }
        if (sessionTable) {
          const sessionCols = tableColumnsStrict(db, sessionTable);
          const sessionIdCol = findColumn(sessionCols, ["id", "session_id", "sessionId"]);
          if (sessionIdCol) {
            totalChanges += runDelete(
              `DELETE FROM ${quoteIdent(sessionTable)} WHERE ${quoteIdent(sessionIdCol)} = ?`,
              [sessionId],
            );
          }
        }
      } else {
        // goose sessions.db
        const messageTable = lower.get("messages") ?? lower.get("message");
        const sessionTable = lower.get("sessions") ?? lower.get("session");
        if (messageTable) {
          const messageCols = tableColumnsStrict(db, messageTable);
          const sidCol = findColumn(messageCols, ["session_id", "sessionId"]);
          if (sidCol) {
            totalChanges += runDelete(
              `DELETE FROM ${quoteIdent(messageTable)} WHERE ${quoteIdent(sidCol)} = ?`,
              [sessionId],
            );
          }
        }
        if (sessionTable) {
          const sessionCols = tableColumnsStrict(db, sessionTable);
          const idCol = findColumn(sessionCols, ["id", "session_id", "sessionId"]);
          if (idCol) {
            totalChanges += runDelete(
              `DELETE FROM ${quoteIdent(sessionTable)} WHERE ${quoteIdent(idCol)} = ?`,
              [sessionId],
            );
          }
        }
      }

      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  } finally {
    try {
      db.close();
    } catch {
      // ignore close failure
    }
  }
  return totalChanges;
}

/**
 * Guard shared index files against concurrent CLI appends between read and write.
 * Checks mtimeMs + size before reading and right before writing; retries up to 2
 * times if modified in between. On persistent contention, pushes a warning and skips.
 */
const CONCURRENCY_SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

function fileStatSignature(filePath: string): string | null {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

function briefRetryPause(): void {
  try {
    Atomics.wait(CONCURRENCY_SLEEP_VIEW, 0, 0, 15);
  } catch {
    // Ignore platforms where Atomics.wait is unavailable.
  }
}

function rewriteFileWithConcurrencyGuard(
  filePath: string,
  computeNextContent: () => string | null,
  outDeleted: string[] | undefined,
  warnings: string[],
): boolean {
  if (!isExistingFile(filePath)) return false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const sigBefore = fileStatSignature(filePath);
    if (!sigBefore) return false;
    const nextContent = computeNextContent();
    if (nextContent === null) return false;
    const sigRightBeforeWrite = fileStatSignature(filePath);
    if (sigBefore === sigRightBeforeWrite) {
      atomicWriteFileSync(filePath, nextContent);
      if (outDeleted && !outDeleted.includes(filePath)) outDeleted.push(filePath);
      return true;
    }
    briefRetryPause();
  }
  warnings.push(`Skipped updating ${filePath}: file changed concurrently during cleanup`);
  return false;
}

/**
 * Filter a JSONL text file via an atomic write ONLY when at least one line changed.
 * Preserves non-JSON lines, surviving line content, and original line endings.
 */
function filterJsonlFileAtomic(
  filePath: string,
  shouldDrop: (parsed: AnyRecord) => boolean,
  outDeleted?: string[],
  warnings: string[] = [],
): boolean {
  return rewriteFileWithConcurrencyGuard(
    filePath,
    () => {
      const raw = fs.readFileSync(filePath, "utf8");
      // Reconstruct exact line/ending pairs.
      const segments: Array<{ line: string; eol: string }> = [];
      let offset = 0;
      while (offset < raw.length) {
        let end = offset;
        while (end < raw.length && raw[end] !== "\n" && raw[end] !== "\r") end += 1;
        let eol = "";
        if (end < raw.length) {
          eol = raw[end] === "\r" && raw[end + 1] === "\n" ? "\r\n" : raw.charAt(end);
        }
        segments.push({ line: raw.slice(offset, end), eol });
        offset = end + eol.length;
      }

      const kept: string[] = [];
      let changed = false;
      for (const seg of segments) {
        let drop = false;
        if (seg.line.trim()) {
          try {
            const parsed = JSON.parse(seg.line) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && shouldDrop(parsed as AnyRecord)) {
              drop = true;
            }
          } catch {
            // Preserve non-JSON lines verbatim.
          }
        }
        if (drop) {
          changed = true;
        } else {
          kept.push(seg.line + seg.eol);
        }
      }
      return changed ? kept.join("") : null;
    },
    outDeleted,
    warnings,
  );
}

function filterJsonArrayFileAtomic(
  filePath: string,
  shouldDrop: (item: AnyRecord) => boolean,
  outDeleted?: string[],
  warnings: string[] = [],
): boolean {
  return rewriteFileWithConcurrencyGuard(
    filePath,
    () => {
      try {
        const raw = fs.readFileSync(filePath, "utf8");
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) return null;
        const kept = parsed.filter(
          (item) => !(item && typeof item === "object" && shouldDrop(item as AnyRecord)),
        );
        if (kept.length === parsed.length) return null;
        return JSON.stringify(kept, null, 2);
      } catch {
        return null;
      }
    },
    outDeleted,
    warnings,
  );
}

function cleanupCodexCompanions(
  home: string,
  env: NodeJS.ProcessEnv,
  sessionId: string,
  location: CliTranscriptLocation | null,
  deletedPaths: string[],
  warnings: string[],
): void {
  void location;
  const base = env.CODEX_HOME ? expandHomeDir(env.CODEX_HOME, home) : path.join(home, ".codex");

  for (const sub of ["sessions", "archived_sessions"]) {
    for (const file of collectFiles(path.join(base, sub), 4, (_p, name) => isCodexRolloutFileForSession(name, sessionId))) {
      removeFileIfPresent(file, deletedPaths);
    }
  }

  removeFileIfPresent(path.join(base, "thread-writer-locks", `${sessionId}.lock`), deletedPaths);

  // session_index.jsonl: remove entries with .id === sessionId (also check file-based index locations)
  filterJsonlFileAtomic(
    path.join(base, "session_index.jsonl"),
    (obj) => obj.id === sessionId,
    deletedPaths,
    warnings,
  );

  // sqlite/codex.db (Codex Desktop sidebar database)
  withCompanionSqliteDb(path.join(base, "sqlite", "codex.db"), warnings, deletedPaths, (db) => {
    const { findTable, hasCol, runDelete, deleteWhereCol } = makeTableHelper(db);
    let changes = 0;
    for (const table of [
      "local_thread_catalog",
      "local_thread_catalog_scan_entries",
      "thread_timeline_ledger",
      "active_chat_turns",
      "automation_runs",
      "inbox_items",
      "live_visualization_suggestions",
      "local_heartbeat_runs",
    ]) {
      changes += deleteWhereCol(table, "thread_id", sessionId);
    }
    if (changes > 0) {
      const metaTable = findTable("local_thread_catalog_metadata");
      if (hasCol(metaTable, "catalog_revision") && hasCol(metaTable, "id")) {
        runDelete(
          `UPDATE ${quoteIdent(metaTable!)} SET catalog_revision = catalog_revision + 1 WHERE id = 1`,
          [],
        );
      }
    }
    return changes;
  });

  // Versioned SQLite DBs in top-level base only.
  let versionedFiles: string[] = [];
  try {
    versionedFiles = fs.readdirSync(base).filter((name) => {
      const full = path.join(base, name);
      try {
        return fs.statSync(full).isFile();
      } catch {
        return false;
      }
    });
  } catch {
    versionedFiles = [];
  }

  for (const name of versionedFiles) {
    const full = path.join(base, name);
    if (/^state_\d+\.sqlite$/.test(name)) {
      withCompanionSqliteDb(full, warnings, deletedPaths, (db) => {
        const { findTable, hasCol, runDelete, deleteWhereCol } = makeTableHelper(db);
        let changes = 0;
        for (const t of ["thread_attachments", "guardian_review_feedback", "thread_dynamic_tools", "thread_read_receipts"]) {
          changes += deleteWhereCol(t, "thread_id", sessionId);
        }
        const edgeTable = findTable("thread_spawn_edges");
        if (hasCol(edgeTable, "parent_thread_id") && hasCol(edgeTable, "child_thread_id")) {
          changes += runDelete(
            `DELETE FROM ${quoteIdent(edgeTable!)} WHERE parent_thread_id = ? OR child_thread_id = ?`,
            [sessionId, sessionId],
          );
        } else if (hasCol(edgeTable, "parent_thread_id")) {
          changes += deleteWhereCol("thread_spawn_edges", "parent_thread_id", sessionId);
        } else if (hasCol(edgeTable, "child_thread_id")) {
          changes += deleteWhereCol("thread_spawn_edges", "child_thread_id", sessionId);
        }
        changes += deleteWhereCol("session_model_ids", "session_id", sessionId);
        changes += deleteWhereCol("threads", "id", sessionId);
        return changes;
      });
    } else if (/^thread_history_\d+\.sqlite$/.test(name)) {
      withCompanionSqliteDb(full, warnings, deletedPaths, (db) => {
        const { deleteWhereCol } = makeTableHelper(db);
        let changes = 0;
        for (const t of ["thread_items", "thread_turns", "thread_realtime_items", "thread_history_projection_state"]) {
          changes += deleteWhereCol(t, "thread_id", sessionId);
        }
        return changes;
      });
    } else if (/^turn_metadata_\d+\.sqlite$/.test(name)) {
      withCompanionSqliteDb(full, warnings, deletedPaths, (db) => {
        const { findTable, hasCol, runDelete, deleteWhereCol } = makeTableHelper(db);
        let changes = 0;
        const facts = findTable("facts");
        const turns = findTable("turns");
        if (hasCol(facts, "turn") && hasCol(turns, "id") && hasCol(turns, "rollout")) {
          changes += runDelete(
            `DELETE FROM ${quoteIdent(facts!)} WHERE turn IN (SELECT id FROM ${quoteIdent(turns!)} WHERE rollout = ?)`,
            [sessionId],
          );
        }
        changes += deleteWhereCol("turns", "rollout", sessionId);
        return changes;
      });
    } else if (/^queue_\d+\.sqlite$/.test(name)) {
      withCompanionSqliteDb(full, warnings, deletedPaths, (db) => {
        const { deleteWhereCol } = makeTableHelper(db);
        return deleteWhereCol("queued_items", "thread_id", sessionId) +
          deleteWhereCol("queued_thread_revisions", "thread_id", sessionId);
      });
    } else if (/^goals_\d+\.sqlite$/.test(name)) {
      withCompanionSqliteDb(full, warnings, deletedPaths, (db) => {
        const { deleteWhereCol } = makeTableHelper(db);
        return deleteWhereCol("thread_goal_continuation_deferrals", "thread_id", sessionId) +
          deleteWhereCol("thread_goals", "thread_id", sessionId);
      });
    } else if (/^memories(?:_v\d+)?_\d+\.sqlite$/.test(name)) {
      withCompanionSqliteDb(full, warnings, deletedPaths, (db) => {
        const { deleteWhereCol } = makeTableHelper(db);
        return deleteWhereCol("stage1_outputs", "thread_id", sessionId);
      });
    } else if (/^logs_\d+\.sqlite$/.test(name)) {
      withCompanionSqliteDb(full, warnings, deletedPaths, (db) => {
        const { deleteWhereCol } = makeTableHelper(db);
        return deleteWhereCol("logs", "thread_id", sessionId);
      });
    }
  }

  withCompanionSqliteDb(path.join(base, ".codex-global-state.sqlite"), warnings, deletedPaths, (db) => {
    const { findTable, findCols, hasCol, runDelete } = makeTableHelper(db);
    const settings = findTable("settings");
    if (!hasCol(settings, "key")) return 0;
    const keyCol = findCols(settings).find((c) => c.toLowerCase() === "key")!;
    const keys = [
      `thread-tab-routes-v1:${sessionId}`,
      `thread-reference-capability:${sessionId}`,
      `thread-client-id-v1:local%3A${sessionId}`,
      `pending-side-chat-title:["local","${sessionId}"]`,
    ];
    let changes = 0;
    for (const key of keys) {
      changes += runDelete(`DELETE FROM ${quoteIdent(settings!)} WHERE ${quoteIdent(keyCol)} = ?`, [key]);
    }
    return changes;
  });
}

function cleanupClaudeCompanions(
  home: string,
  env: NodeJS.ProcessEnv,
  sessionId: string,
  location: CliTranscriptLocation | null,
  deletedPaths: string[],
  warnings: string[],
): void {
  const base = env.CLAUDE_CONFIG_DIR ? expandHomeDir(env.CLAUDE_CONFIG_DIR, home) : path.join(home, ".claude");
  const projectsRoot = path.join(base, "projects");
  if (location) {
    removeFileIfPresent(location.path, deletedPaths);
    const dir = path.dirname(location.path);
    removeSessionDirGuarded(path.join(dir, sessionId), [sessionId], deletedPaths);
  }
  // Also sweep any other project dirs that may hold the same session id.
  for (const projectDir of listImmediateSubdirs(projectsRoot)) {
    removeFileIfPresent(path.join(projectDir, `${sessionId}.jsonl`), deletedPaths);
    removeSessionDirGuarded(path.join(projectDir, sessionId), [sessionId], deletedPaths);
  }
  removeSessionDirGuarded(path.join(base, "session-env", sessionId), [sessionId], deletedPaths);
  removeSessionDirGuarded(path.join(base, "file-history", sessionId), [sessionId], deletedPaths);
  filterJsonlFileAtomic(path.join(base, "history.jsonl"), (obj) => obj.sessionId === sessionId, deletedPaths, warnings);

  const indexTargets: string[] = [];
  if (location) {
    indexTargets.push(path.join(path.dirname(location.path), "sessions-index.json"));
  } else {
    for (const dir of listImmediateSubdirs(projectsRoot)) {
      indexTargets.push(path.join(dir, "sessions-index.json"));
    }
  }
  for (const indexPath of indexTargets) {
    if (!isExistingFile(indexPath)) continue;
    rewriteFileWithConcurrencyGuard(
      indexPath,
      () => {
        try {
          const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8")) as unknown;
          if (Array.isArray(parsed)) {
            const kept = parsed.filter((entry) => !(entry && typeof entry === "object" && (entry as AnyRecord).sessionId === sessionId));
            return kept.length !== parsed.length ? JSON.stringify(kept, null, 2) : null;
          }
          if (parsed && typeof parsed === "object" && Array.isArray((parsed as AnyRecord).entries)) {
            const obj = parsed as AnyRecord;
            const entries = obj.entries as unknown[];
            const kept = entries.filter((entry) => !(entry && typeof entry === "object" && (entry as AnyRecord).sessionId === sessionId));
            return kept.length !== entries.length ? JSON.stringify({ ...obj, entries: kept }, null, 2) : null;
          }
        } catch {
          // Ignore malformed index files.
        }
        return null;
      },
      deletedPaths,
      warnings,
    );
  }
}

function cleanupCopilotCompanions(
  home: string,
  env: NodeJS.ProcessEnv,
  sessionId: string,
  location: CliTranscriptLocation | null,
  deletedPaths: string[],
  warnings: string[],
): void {
  const base = env.COPILOT_HOME ? expandHomeDir(env.COPILOT_HOME, home) : path.join(home, ".copilot");
  const canRemoveCopilotSessionDir = (dir: string): boolean => {
    if (sessionId.startsWith(".") || path.basename(dir) !== sessionId) return false;
    return isExistingFile(path.join(dir, "events.jsonl")) || isExistingFile(path.join(dir, "workspace.yaml"));
  };
  if (location) {
    const dir = path.dirname(location.path);
    if (path.basename(location.path) === "events.jsonl" && path.basename(dir) === sessionId) {
      if (canRemoveCopilotSessionDir(dir)) {
        removeSessionDirGuarded(dir, [sessionId], deletedPaths);
      } else {
        removeFileIfPresent(location.path, deletedPaths);
      }
    } else {
      removeFileIfPresent(location.path, deletedPaths);
    }
  }
  const copilotSessionDir = path.join(base, "session-state", sessionId);
  if (canRemoveCopilotSessionDir(copilotSessionDir)) {
    removeSessionDirGuarded(copilotSessionDir, [sessionId], deletedPaths);
  }
  removeFileIfPresent(path.join(base, "chats", `${sessionId}.jsonl`), deletedPaths);
  removeFileIfPresent(path.join(base, "session-state", ".session-operation-locks", `${sessionId}.lock`), deletedPaths);

  withCompanionSqliteDb(path.join(base, "session-store.db"), warnings, deletedPaths, (db) => {
    const { deleteWhereCol } = makeTableHelper(db);
    let changes = 0;
    for (const table of [
      "assistant_usage_events",
      "checkpoints",
      "forge_trajectory_events",
      "session_files",
      "session_refs",
      "turns",
      "search_index",
    ]) {
      changes += deleteWhereCol(table, "session_id", sessionId);
    }
    changes += deleteWhereCol("sessions", "id", sessionId);
    return changes;
  });
}

function isDshGroupDirName(name: string): boolean {
  return name.startsWith("--") || (name.startsWith("-") && name.endsWith("-"));
}

function dshDirLooksLikeSessionLeaf(dir: string, sessionId: string, bareSid: string): boolean {
  const base = path.basename(dir);
  if (!base || base.startsWith(".") || isDshGroupDirName(base)) return false;
  const allowedLeafNames = [...new Set([sessionId, bareSid, `session-${bareSid}`])];
  if (!allowedLeafNames.includes(base)) return false;
  if (base === `session-${bareSid}`) return true;
  // Non-canonical leaf name must actually contain session data files.
  return safeReaddir(dir).some(
    (entry) => entry.isFile() && /\.(jsonl|json)(\.zst|\.zstd)?$/i.test(entry.name),
  );
}

function cleanupDshCompanions(
  home: string,
  env: NodeJS.ProcessEnv,
  sessionId: string,
  location: CliTranscriptLocation | null,
  deletedPaths: string[],
): void {
  const base = env.DSH_HOME ? expandHomeDir(env.DSH_HOME, home) : path.join(home, ".dsh");
  const bareSid = dshBareSid(sessionId);
  const allowedLeafNames = [...new Set([sessionId, bareSid, `session-${bareSid}`])];
  if (location) {
    const dir = path.dirname(location.path);
    if (dshDirLooksLikeSessionLeaf(dir, sessionId, bareSid)) {
      removeSessionDirGuarded(dir, allowedLeafNames, deletedPaths);
    } else {
      removeFileIfPresent(location.path, deletedPaths);
    }
  }
  // Also remove per-session leaf dirs strictly INSIDE session project groups (never group dirs themselves).
  const sessionsRoot = path.join(base, "sessions");
  for (const groupDir of listImmediateSubdirs(sessionsRoot)) {
    for (const leafName of allowedLeafNames) {
      const leafDir = path.join(groupDir, leafName);
      if (!dshDirLooksLikeSessionLeaf(leafDir, sessionId, bareSid)) continue;
      removeSessionDirGuarded(leafDir, allowedLeafNames, deletedPaths);
    }
  }
  for (const rewind of [
    path.join(base, "rewind-snapshots", `session-${bareSid}`),
    path.join(base, "rewind-snapshots", sessionId),
  ]) {
    if (!removeSessionDirGuarded(rewind, [sessionId, `session-${bareSid}`], deletedPaths)) {
      removeFileIfPresent(rewind, deletedPaths);
    }
  }
  const cacheRoot = path.join(base, "storages", "session_projcache");
  for (const entry of safeReaddir(cacheRoot)) {
    const name = entry.name;
    const matches =
      name === sessionId ||
      name === `session-${bareSid}` ||
      name.startsWith(`${sessionId}.`) ||
      name.startsWith(`session-${bareSid}.`);
    if (!matches) continue;
    const full = path.join(cacheRoot, name);
    if (entry.isDirectory()) {
      removeSessionDirGuarded(full, [name], deletedPaths);
    } else {
      removeFileIfPresent(full, deletedPaths);
    }
  }
}

export function deleteCliSession(
  backendOrOptions: string | (DeleteCliSessionOptions & { backend: string; session_id?: string; sessionId?: string }),
  sessionIdInput?: string | DeleteCliSessionOptions,
  optionsInput: DeleteCliSessionOptions = {},
): DeleteCliSessionResult {
  let backend: string;
  let sessionId: string;
  let options: DeleteCliSessionOptions;
  if (typeof backendOrOptions === "object" && backendOrOptions !== null) {
    options = backendOrOptions;
    backend = options.backend ?? "";
    sessionId = options.session_id ?? options.sessionId ?? "";
  } else {
    backend = typeof backendOrOptions === "string" ? backendOrOptions : "";
    sessionId = typeof sessionIdInput === "string" ? sessionIdInput : "";
    options = (typeof sessionIdInput === "object" && sessionIdInput !== null ? sessionIdInput : optionsInput) ?? {};
  }

  assertValidSessionId(sessionId);

  const location = locateCliTranscript(backend, sessionId, options);
  const env = options.env ?? process.env;
  const home = resolveHome(options);
  const deletedPaths: string[] = [];
  const warnings: string[] = [];
  const effectiveBackend = location?.backend || backend;
  const locPath = location ? path.resolve(location.path) : null;

  if (location && location.format === "sqlite") {
    // Primary SQLite transcript store: errors MUST propagate so plugin tracking
    // is never wiped while the primary native session rows remain intact.
    const changes = deleteSqliteSessionRows(effectiveBackend, locPath!, sessionId);
    if (changes > 0) deletedPaths.push(locPath!);
    invalidateTranscriptCache(locPath!);
    return {
      ok: true,
      backend: effectiveBackend,
      session_id: sessionId,
      cli_deleted: deletedPaths.length > 0,
      deleted_paths: deletedPaths,
    };
  }

  switch (effectiveBackend) {
    case "claude":
      cleanupClaudeCompanions(home, env, sessionId, location, deletedPaths, warnings);
      break;
    case "codex":
      if (locPath) {
        let stem = locPath;
        if (stem.endsWith(".jsonl.zst")) stem = stem.slice(0, -".jsonl.zst".length);
        else if (stem.endsWith(".jsonl")) stem = stem.slice(0, -".jsonl".length);
        removeFileIfPresent(`${stem}.jsonl`, deletedPaths);
        removeFileIfPresent(`${stem}.jsonl.zst`, deletedPaths);
      }
      cleanupCodexCompanions(home, env, sessionId, location, deletedPaths, warnings);
      break;
    case "pi":
      if (locPath) removeFileIfPresent(locPath, deletedPaths);
      break;
    case "dsh":
      cleanupDshCompanions(home, env, sessionId, location, deletedPaths);
      break;
    case "copilot":
      cleanupCopilotCompanions(home, env, sessionId, location, deletedPaths, warnings);
      break;
    case "gemini":
    case "qwen": {
      if (locPath) removeFileIfPresent(locPath, deletedPaths);
      if (effectiveBackend === "gemini") {
        const base = env.GEMINI_CLI_HOME ? expandHomeDir(env.GEMINI_CLI_HOME, home) : path.join(home, ".gemini");
        const logsTargets = new Set<string>();
        if (locPath) {
          // locPath: <base>/tmp/<project>/chats/<file> or <base>/projects/<project>/...
          // Project dir is parent of `chats/` (or parent dir for projects/).
          let dir = path.dirname(locPath);
          if (path.basename(dir) === "chats") dir = path.dirname(dir);
          logsTargets.add(path.join(dir, "logs.json"));
        }
        if (!location) {
          for (const dir of listImmediateSubdirs(path.join(base, "tmp"))) {
            logsTargets.add(path.join(dir, "logs.json"));
          }
        }
        for (const logsFile of logsTargets) {
          filterJsonArrayFileAtomic(logsFile, (item) => item.sessionId === sessionId, deletedPaths, warnings);
        }
      }
      break;
    }
    case "kimi": {
      if (!locPath) break;
      let cursor = path.dirname(locPath);
      for (let depth = 0; depth < 5 && path.basename(cursor) !== sessionId; depth += 1) {
        const parent = path.dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
      if (path.basename(cursor) === sessionId && removeSessionDirGuarded(cursor, [sessionId], deletedPaths)) {
        // Removed whole per-session directory.
      } else {
        removeFileIfPresent(locPath, deletedPaths);
      }
      break;
    }
    case "droid":
      if (locPath) {
        removeFileIfPresent(locPath, deletedPaths);
        removeFileIfPresent(path.join(path.dirname(locPath), `${sessionId}.settings.json`), deletedPaths);
      }
      break;
    case "cursor": {
      const base = env.CURSOR_HOME ? expandHomeDir(env.CURSOR_HOME, home) : path.join(home, ".cursor");
      if (locPath) {
        const dir = path.dirname(locPath);
        if (path.basename(dir) === sessionId && path.basename(path.dirname(dir)) === "agent-transcripts") {
          removeSessionDirGuarded(dir, [sessionId], deletedPaths);
        } else if (path.basename(locPath) === `${sessionId}.jsonl` && path.basename(dir) === "agent-transcripts") {
          removeFileIfPresent(locPath, deletedPaths);
          removeSessionDirGuarded(path.join(dir, sessionId), [sessionId], deletedPaths);
        } else {
          removeFileIfPresent(locPath, deletedPaths);
        }
      }
      // Also sweep all project agent-transcripts dirs for <sid>.jsonl and <sid>/.
      for (const projectDir of listImmediateSubdirs(path.join(base, "projects"))) {
        const transcriptsDir = path.join(projectDir, "agent-transcripts");
        removeFileIfPresent(path.join(transcriptsDir, `${sessionId}.jsonl`), deletedPaths);
        removeSessionDirGuarded(path.join(transcriptsDir, sessionId), [sessionId], deletedPaths);
      }
      const chatsRoot = path.join(base, "chats");
      for (const chatDir of listImmediateSubdirs(chatsRoot)) {
        removeSessionDirGuarded(path.join(chatDir, sessionId), [sessionId], deletedPaths);
      }
      break;
    }
    case "opencode": {
      if (location && location.format === "opencode-dir") {
        const dir = location.path;
        removeSessionDirGuarded(dir, [sessionId], deletedPaths);
        const storageDir = path.dirname(path.dirname(dir));
        const sessionStorageRoot = path.join(storageDir, "session");
        const sessionContainers = [sessionStorageRoot, ...listImmediateSubdirs(sessionStorageRoot)];
        for (const container of sessionContainers) {
          removeFileIfPresent(path.join(container, `${sessionId}.json`), deletedPaths);
        }
      } else if (locPath) {
        removeFileIfPresent(locPath, deletedPaths);
      }
      break;
    }
    case "goose":
      if (locPath) removeFileIfPresent(locPath, deletedPaths);
      break;
    default:
      if (location && locPath && location.capabilities.delete) removeFileIfPresent(locPath, deletedPaths);
      break;
  }

  if (location) invalidateTranscriptCache(location.path);
  for (const p of deletedPaths) invalidateTranscriptCache(p);

  return withWarnings({
    ok: true,
    backend: effectiveBackend,
    session_id: sessionId,
    cli_deleted: deletedPaths.length > 0,
    deleted_paths: deletedPaths,
  }, warnings);
}

function withWarnings(result: DeleteCliSessionResult, warnings: string[]): DeleteCliSessionResult {
  if (warnings.length > 0) result.warnings = [...new Set(warnings)];
  return result;
}
