import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { atomicWriteFileSync } from "./user-config.ts";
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
  return filePath.endsWith(".zst") || filePath.endsWith(".zstd");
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
      return { read: true, rewind: true, fork: true };
    case "codex":
    case "dsh":
      return { read: true, rewind: true, fork: true };
    case "opencode":
    case "goose":
      return { read: true, rewind: true, fork: true };
    default:
      return { read: false, rewind: false, fork: false };
  }
}

function capsForFile(backend: string, filePath: string, format: TranscriptFormat): TranscriptCapabilities {
  if (format === "sqlite") return { read: true, rewind: false, fork: false };
  const base = getBackendTranscriptCapabilities(backend);
  if (isZstdFile(filePath)) {
    const canZstd = hasZstdRead() && zstdWriteAvailable();
    return {
      read: hasZstdRead(),
      rewind: base.rewind && canZstd,
      fork: base.fork && canZstd,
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
        (file, name) => {
          if (!name.endsWith(".jsonl") && !name.endsWith(".jsonl.zst")) return false;
          return (
            name === `${sessionId}.jsonl` ||
            name === `${sessionId}.jsonl.zst` ||
            name.endsWith(`-${sessionId}.jsonl`) ||
            name.endsWith(`-${sessionId}.jsonl.zst`)
          );
        },
      );
      const best = sortNewestFirst(files)[0];
      return best ? makeLocation(backend, sessionId, best, "jsonl", { compressed: isZstdFile(best) }) : null;
    }

    case "pi": {
      const base = env.PI_CODING_AGENT_DIR
        ? expandHomeDir(env.PI_CODING_AGENT_DIR, home)
        : path.join(home, ".pi", "agent");
      const sessionsRoot = path.join(base, "sessions");
      const matchesName = (name: string) =>
        name === `${sessionId}.jsonl` || name.endsWith(`_${sessionId}.jsonl`);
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
      const bareSid = sessionId.startsWith("session-") ? sessionId.slice("session-".length) : sessionId;
      if (!isValidTranscriptSessionId(bareSid)) return null;
      const sessionsRoot = path.join(base, "sessions");
      const groupDirs = [sessionsRoot, ...orderedCwdDirs(sessionsRoot, options)];
      const candidates: Array<{ file: string; version: number; mtime: number }> = [];
      const considerFile = (file: string) => {
        const name = path.basename(file);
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
          if (entry.name.includes(bareSid)) considerFile(path.join(groupDir, entry.name));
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
            if (!name.includes(sessionId)) return false;
            if (!name.endsWith(".jsonl") && !name.endsWith(".json")) return false;
            if (backend === "qwen" && root.endsWith("projects") && !(name.startsWith(`${sessionId}.`) || name.includes(sessionId))) return false;
            return path.basename(path.dirname(filePath)) === "chats" || root.endsWith("projects");
          },
        )) {
          matches.push(file);
        }
      }
      const best = sortNewestFirst(matches)[0];
      if (!best) return null;
      return makeLocation(backend, sessionId, best, best.endsWith(".json") ? "json" : "jsonl");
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
            .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl") && entry.name !== "subagents")
            .map((entry) => path.join(nestedDir, entry.name))
            .filter((file) => !file.split(path.sep).includes("subagents"));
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
            capabilities: { read: true, rewind: true, fork: true },
          });
        }
        const dbPath = path.join(dataDir, "opencode.db");
        if (isExistingFile(dbPath) && sqliteTranscriptDbUsable(dbPath, "opencode")) {
          return makeLocation(backend, sessionId, dbPath, "sqlite", {
            dataDir,
            capabilities: { read: true, rewind: false, fork: false },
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
            capabilities: { read: true, rewind: true, fork: true },
          });
        }
        const dbPath = path.join(dataDir, "sessions", "sessions.db");
        if (isExistingFile(dbPath) && sqliteTranscriptDbUsable(dbPath, "goose")) {
          return makeLocation(backend, sessionId, dbPath, "sqlite", {
            dataDir,
            capabilities: { read: true, rewind: false, fork: false },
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
  const maxBytes = Math.max(1024, opts.maxBytes ?? MAX_TRANSCRIPT_BYTES);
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
    backend = options.backend;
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
    backend = options.backend;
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
