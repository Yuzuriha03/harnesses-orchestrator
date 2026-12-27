import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isValidConversationId, planDataDir } from "./plan-grants.ts";

export function resolveTrustedEnvConversationId(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.ANTIGRAVITY_CONVERSATION_ID?.trim() || env.AGY_CONVERSATION_ID?.trim() || null;
}

export const COLLAB_GRANT_TTL_MS = 30_000;
export const COLLAB_GRANT_NONCE_KEY = "_collab_grant";
export const COLLAB_GRANT_TOOLS = [
  "CollabBus", "StartTask", "StartBatch", "ResumeTask", "RunTask", "CheckTasks",
  "WaitTasks", "CancelTask", "SteerTask", "RewindSession", "ForkSession", "DeleteSession",
] as const;
export type CollabGrantTool = typeof COLLAB_GRANT_TOOLS[number];

export function isCollabGrantTool(value: unknown): value is CollabGrantTool {
  return COLLAB_GRANT_TOOLS.some(tool => value === tool);
}

export function isPlainInitialDispatch(tool: string, args: Record<string, unknown>): boolean {
  const usesPeer = (task: Record<string, unknown>) =>
    task.collab === true || task.group_id !== undefined || task.peer_handle !== undefined ||
    task.owned_paths !== undefined || task.standby === true ||
    task.wake_on !== undefined || task.max_wake_rounds !== undefined;
  if (tool === "StartTask" || tool === "RunTask") return !usesPeer(args);
  if (tool !== "StartBatch" || args.collab === true || args.group_id !== undefined) return false;
  return !Array.isArray(args.tasks) || !args.tasks.some(task =>
    task && typeof task === "object" && !Array.isArray(task) && usesPeer(task));
}

export function canonicalizeArgs(value: unknown): string {
  function encode(item: unknown, root = false): string {
    if (Array.isArray(item)) {
      return "[" + Array.from(item, entry => encode(entry ?? null)).join(",") + "]";
    }
    if (item && typeof item === "object" &&
        [Object.prototype, null].includes(Object.getPrototypeOf(item))) {
      const obj = item as Record<string, unknown>;
      return "{" + Object.keys(obj).sort()
        .filter(key => !(root && key === COLLAB_GRANT_NONCE_KEY) && obj[key] !== undefined)
        .map(key => JSON.stringify(key) + ":" + encode(obj[key])).join(",") + "}";
    }
    return JSON.stringify(item);
  }
  return encode(value, true);
}

export function hashCanonicalArgs(args: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalizeArgs(args)).digest("hex");
}

export function resolveCollabGrantsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(planDataDir(env), "collab-grants");
}

interface GrantRequest {
  conversationId: string;
  tool: CollabGrantTool;
  args: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
  now?: number;
}

function validNonce(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

function validGrants(dir: string, now: number) {
  const entries = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json") && !/^grant-.*\.tmp$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) continue;
      if (name.endsWith(".tmp")) {
        if (now - stat.mtimeMs > COLLAB_GRANT_TTL_MS) fs.unlinkSync(file);
        continue;
      }
      const raw = fs.readFileSync(file, "utf8");
      let grant;
      try { grant = JSON.parse(raw); } catch { grant = null; }
      if (grant?.v !== 1 || !validNonce(grant.nonce) || !isValidConversationId(grant.conversationId) ||
          !isCollabGrantTool(grant.tool) || typeof grant.argsHash !== "string" ||
          !/^[a-f0-9]{64}$/.test(grant.argsHash) || !Number.isFinite(grant.expiresAt) ||
          grant.expiresAt <= now) {
        fs.unlinkSync(file);
        continue;
      }
      entries.push({ file, grant });
    } catch {
      // A competing consumer may already have removed this file.
    }
  }
  return entries;
}

export function issueCollabGrant({
  conversationId, tool, args, env, now = Date.now(),
}: GrantRequest): string | null {
  if (!isValidConversationId(conversationId) || !isCollabGrantTool(tool)) return null;
  const dir = resolveCollabGrantsDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) return null;
  validGrants(dir, now);
  const nonce = randomBytes(16).toString("hex");
  const data = JSON.stringify({
    v: 1, nonce, conversationId, tool, argsHash: hashCanonicalArgs(args),
    expiresAt: now + COLLAB_GRANT_TTL_MS,
  });
  const prefix = path.join(dir, `grant-${randomBytes(16).toString("hex")}`);
  try {
    fs.writeFileSync(prefix + ".tmp", data, { flag: "wx", mode: 0o600 });
    fs.renameSync(prefix + ".tmp", prefix + ".json");
    return nonce;
  } catch (error) {
    try { fs.unlinkSync(prefix + ".tmp"); } catch {}
    throw error;
  }
}

function equal(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

type GrantIdentity = Pick<GrantRequest, "conversationId" | "env" | "now"> & { nonce: unknown };

function removeGrant(
  { nonce, conversationId, env, now = Date.now() }: GrantIdentity,
  matches: (tool: CollabGrantTool, argsHash: string) => boolean,
): boolean {
  if (!validNonce(nonce) || !isValidConversationId(conversationId)) return false;
  const dir = resolveCollabGrantsDir(env);
  try {
    if (!fs.lstatSync(dir).isDirectory()) return false;
    for (const { file, grant } of validGrants(dir, now)) {
      if (!equal(nonce, grant.nonce) || grant.conversationId !== conversationId ||
          !matches(grant.tool, grant.argsHash)) continue;
      fs.unlinkSync(file);
      return true;
    }
  } catch {
    // Missing, concurrently consumed or inaccessible grants cannot authorize a call.
  }
  return false;
}

export function invalidateCollabGrant(identity: GrantIdentity): boolean {
  return removeGrant(identity, () => true);
}

export function consumeCollabGrant(request: GrantRequest & { nonce: unknown }): boolean {
  if (!isCollabGrantTool(request.tool)) return false;
  return removeGrant(request, (tool, hash) => tool === request.tool && equal(hashCanonicalArgs(request.args), hash));
}
