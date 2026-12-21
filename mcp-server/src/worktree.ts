import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SAFE_GIT_CONFIG_ARGS = [
  "-c",
  "core.fsmonitor=",
  "-c",
  "diff.external=",
  "-c",
  "core.hooksPath=",
] as const;

/**
 * Create a detached Git worktree in os.tmpdir()/harnesses-worktrees/<repo>-<shortId>.
 */
export function createTempWorktree(baseDir: string): string {
  const top = spawnSync(
    "git",
    [...SAFE_GIT_CONFIG_ARGS, "-C", baseDir, "rev-parse", "--show-toplevel"],
    {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    },
  );
  const repoRoot = (top.stdout || "").trim();
  if (top.error || top.status !== 0 || !repoRoot) {
    throw new Error(`worktree=true requires a Git repository (cwd: ${baseDir}).`);
  }

  const repoName = path.basename(path.resolve(repoRoot)) || "repo";
  const shortId = randomBytes(4).toString("hex");
  const worktreeRoot = path.join(os.tmpdir(), "harnesses-worktrees");
  const worktreeDir = path.join(worktreeRoot, `${repoName}-${shortId}`);
  fs.mkdirSync(worktreeRoot, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(worktreeRoot, 0o700);
  } catch {
    // Best-effort on platforms without POSIX permission bits.
  }

  const added = spawnSync(
    "git",
    [
      ...SAFE_GIT_CONFIG_ARGS,
      "-C",
      repoRoot,
      "worktree",
      "add",
      "--detach",
      worktreeDir,
      "HEAD",
    ],
    {
      encoding: "utf8",
      timeout: 30000,
      windowsHide: true,
    },
  );
  if (added.error || added.status !== 0) {
    const detail =
      (added.stderr || "").trim() ||
      (added.stdout || "").trim() ||
      (added.error ? added.error.message : "");
    throw new Error(`git worktree add failed: ${detail}`);
  }

  return worktreeDir;
}

function normalizePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInsideTempWorktreeRoot(candidate: string): boolean {
  const root = path.join(os.tmpdir(), "harnesses-worktrees");
  let realRoot = root;
  let realCandidate = candidate;
  try {
    realRoot = fs.realpathSync(root);
    realCandidate = fs.realpathSync(candidate);
  } catch {
    realRoot = path.resolve(root);
    realCandidate = path.resolve(candidate);
  }
  const rel = path.relative(normalizePath(realRoot), normalizePath(realCandidate));
  return (
    Boolean(rel) &&
    rel !== "." &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

/**
 * Returns true if the tracked worktree has uncommitted/untracked changes or
 * commits not present in the main repository HEAD (fails safe to true on error).
 */
export function isWorktreeDirty(
  worktreePath: string | null | undefined,
  mainWorkdir?: string | null,
): boolean {
  if (!worktreePath) return false;
  const resolved = path.resolve(worktreePath);
  if (!fs.existsSync(resolved)) return false;
  const status = spawnSync(
    "git",
    [...SAFE_GIT_CONFIG_ARGS, "-C", resolved, "status", "--porcelain"],
    { encoding: "utf8", timeout: 10000, windowsHide: true },
  );
  if (status.error || status.status !== 0) return true;
  if ((status.stdout || "").trim().length > 0) return true;

  // Also check for committed work ahead of the main repo HEAD.
  let mainRoot = mainWorkdir ? path.resolve(mainWorkdir) : null;
  if (!mainRoot) {
    const listRes = spawnSync(
      "git",
      [...SAFE_GIT_CONFIG_ARGS, "-C", resolved, "worktree", "list", "--porcelain"],
      { encoding: "utf8", timeout: 10000, windowsHide: true },
    );
    if (!listRes.error && listRes.status === 0) {
      for (const line of (listRes.stdout || "").split(/\r?\n/)) {
        if (line.startsWith("worktree ")) {
          mainRoot = line.slice("worktree ".length).trim() || null;
          break;
        }
      }
    }
  }
  if (mainRoot && normalizePath(mainRoot) !== normalizePath(resolved)) {
    const mainHead = spawnSync(
      "git",
      [...SAFE_GIT_CONFIG_ARGS, "-C", mainRoot, "rev-parse", "HEAD"],
      { encoding: "utf8", timeout: 10000, windowsHide: true },
    );
    const wtHead = spawnSync(
      "git",
      [...SAFE_GIT_CONFIG_ARGS, "-C", resolved, "rev-parse", "HEAD"],
      { encoding: "utf8", timeout: 10000, windowsHide: true },
    );
    const mainSha = (mainHead.stdout || "").trim();
    const wtSha = (wtHead.stdout || "").trim();
    if (
      !mainHead.error &&
      mainHead.status === 0 &&
      !wtHead.error &&
      wtHead.status === 0 &&
      mainSha &&
      wtSha &&
      mainSha !== wtSha
    ) {
      const ahead = spawnSync(
        "git",
        [
          ...SAFE_GIT_CONFIG_ARGS,
          "-C",
          resolved,
          "rev-list",
          "--count",
          `${mainSha}..${wtSha}`,
        ],
        { encoding: "utf8", timeout: 10000, windowsHide: true },
      );
      if (ahead.error || ahead.status !== 0) return true;
      const count = Number((ahead.stdout || "").trim());
      if (!Number.isFinite(count) || count > 0) return true;
    }
  }
  return false;
}

/**
 * Safely remove a detached temp worktree created under os.tmpdir()/harnesses-worktrees/.
 */
export function removeTempWorktree(worktreePath: string | null | undefined): boolean {
  if (!worktreePath) return false;
  const resolved = path.resolve(worktreePath);
  if (!isInsideTempWorktreeRoot(resolved)) return false;
  if (!fs.existsSync(resolved)) return true;

  const listRes = spawnSync(
    "git",
    [...SAFE_GIT_CONFIG_ARGS, "-C", resolved, "worktree", "list", "--porcelain"],
    { encoding: "utf8", timeout: 10000, windowsHide: true },
  );
  let mainRoot = resolved;
  if (!listRes.error && listRes.status === 0) {
    for (const line of (listRes.stdout || "").split(/\r?\n/)) {
      if (line.startsWith("worktree ")) {
        mainRoot = line.slice("worktree ".length).trim() || resolved;
        break;
      }
    }
  }

  const removed = spawnSync(
    "git",
    [
      ...SAFE_GIT_CONFIG_ARGS,
      "-C",
      mainRoot,
      "worktree",
      "remove",
      "--force",
      resolved,
    ],
    { encoding: "utf8", timeout: 15000, windowsHide: true },
  );
  if (!removed.error && removed.status === 0) {
    return true;
  }
  try {
    fs.rmSync(resolved, { recursive: true, force: true });
    if (mainRoot !== resolved) {
      spawnSync("git", [...SAFE_GIT_CONFIG_ARGS, "-C", mainRoot, "worktree", "prune"], {
        encoding: "utf8",
        timeout: 10000,
        windowsHide: true,
      });
    }
    return !fs.existsSync(resolved);
  } catch {
    return false;
  }
}
