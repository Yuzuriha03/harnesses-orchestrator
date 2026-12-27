import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { resolveDataDir } from "./user-config.ts";

export const PLAN_GRANT_TTL_MS = 30_000;
export const SENSITIVE_PLAN_NAME = /^\.env|secret|token|credential|password|id_(?:rsa|dsa|ecdsa|ed25519)|(?:^|[._-])(?:auth|private[-_]?key|api[-_]?key|netrc|npmrc|pypirc|pem|key)(?:[._-]|$)/i;
const GRANT_TOOLS = ["StartTask", "RunTask", "StartBatch"] as const;
export type PlanGrantTool = typeof GRANT_TOOLS[number];

function isGrantTool(value: unknown): value is PlanGrantTool {
  return GRANT_TOOLS.some((tool) => value === tool);
}

export function isSupportedPlanName(name: string): boolean {
  return !SENSITIVE_PLAN_NAME.test(name) && /\.(?:md|markdown|txt|json|ya?ml)$/i.test(name) && !/[:\r\n]/.test(name);
}

export function isValidConversationId(id: string): boolean {
  return typeof id === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(id) && !id.includes("..") && id !== ".";
}

export function normalizeContainmentPath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isStrictlyInsidePath(root: string, target: string): boolean {
  const rel = path.relative(normalizeContainmentPath(root), normalizeContainmentPath(target));
  return !!rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

export function planDataDir(env: NodeJS.ProcessEnv): string {
  return env.PLUGIN_DATA?.trim() || resolveDataDir(env);
}

export function resolvePlanGrantsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(planDataDir(env), "plan-grants");
}

interface GrantRequest {
  target: string;
  conversationId: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
}

function validGrants(dir: string, now: number) {
  const grants = [];
  for (const name of fs.readdirSync(dir)) {
    const temporary = name.startsWith("grant-") && name.endsWith(".tmp");
    if (!temporary && !name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) continue;
      if (temporary) {
        if (now - stat.mtimeMs > PLAN_GRANT_TTL_MS) fs.unlinkSync(file);
        continue;
      }
      const data = fs.readFileSync(file, "utf8");
      let grant: Record<string, unknown> | null;
      try {
        grant = JSON.parse(data);
      } catch {
        grant = null;
      }
      if (grant?.v !== 1 || typeof grant.target !== "string" || !grant.target ||
          typeof grant.conversationId !== "string" || !isValidConversationId(grant.conversationId) ||
          !isGrantTool(grant.tool) ||
          typeof grant.expiresAt !== "number" || !Number.isFinite(grant.expiresAt) || grant.expiresAt < now) {
        fs.unlinkSync(file);
        continue;
      }
      grants.push({ file, target: grant.target, conversationId: grant.conversationId, tool: grant.tool });
    } catch {
      // Another process may already have consumed or pruned this entry.
    }
  }
  return grants;
}

export function issuePlanGrant({
  target, conversationId, tool, count = 1, env, now = Date.now(),
}: GrantRequest & { tool: PlanGrantTool; count?: number }): string[] {
  if (!isValidConversationId(conversationId) || !isGrantTool(tool)) return [];
  const dir = resolvePlanGrantsDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) return [];
  validGrants(dir, now); // Prune stale entries before adding tickets.
  const data = JSON.stringify({ v: 1, target, conversationId, tool, expiresAt: now + PLAN_GRANT_TTL_MS });
  const files: string[] = [];
  const limit = Math.max(1, Math.min(10, Math.trunc(count) || 1));
  for (let i = 0; i < limit; i++) {
    const id = `${now}-${randomBytes(12).toString("hex")}`;
    const tmp = path.join(dir, `grant-${id}.tmp`);
    const file = path.join(dir, `grant-${id}.json`);
    try {
      fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, file);
      files.push(file);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch {}
      throw error;
    }
  }
  return files;
}

export function consumePlanGrant({
  target, conversationId, tool, env, now = Date.now(),
}: GrantRequest & { tool: PlanGrantTool }): boolean {
  if (!isValidConversationId(conversationId) || !isGrantTool(tool)) return false;
  const dir = resolvePlanGrantsDir(env);
  try {
    if (!fs.lstatSync(dir).isDirectory()) return false;
    for (const grant of validGrants(dir, now)) {
      if (grant.conversationId !== conversationId || grant.tool !== tool ||
          normalizeContainmentPath(grant.target) !== normalizeContainmentPath(target)) continue;
      try {
        fs.unlinkSync(grant.file);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
      }
    }
  } catch {
    // Missing or inaccessible grant storage cannot authorize a plan.
  }
  return false;
}
