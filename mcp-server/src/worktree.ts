import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Create a detached Git worktree in os.tmpdir()/harnesses-worktrees/<repo>-<shortId>.
 */
export function createTempWorktree(baseDir: string): string {
  const top = spawnSync("git", ["-C", baseDir, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true,
  });
  const repoRoot = (top.stdout || "").trim();
  if (top.error || top.status !== 0 || !repoRoot) {
    throw new Error(`worktree=true requires a Git repository (cwd: ${baseDir}).`);
  }

  const repoName = path.basename(path.resolve(repoRoot)) || "repo";
  const shortId = randomBytes(4).toString("hex");
  const worktreeDir = path.join(
    os.tmpdir(),
    "harnesses-worktrees",
    `${repoName}-${shortId}`,
  );
  fs.mkdirSync(path.dirname(worktreeDir), { recursive: true });

  const added = spawnSync(
    "git",
    ["-C", repoRoot, "worktree", "add", "--detach", worktreeDir, "HEAD"],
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
  const rel = path.relative(normalizePath(root), normalizePath(candidate));
  return (
    Boolean(rel) &&
    rel !== "." &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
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
    ["-C", resolved, "worktree", "list", "--porcelain"],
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
    ["-C", mainRoot, "worktree", "remove", "--force", resolved],
    { encoding: "utf8", timeout: 15000, windowsHide: true },
  );
  if (!removed.error && removed.status === 0) {
    return true;
  }
  try {
    fs.rmSync(resolved, { recursive: true, force: true });
    if (mainRoot !== resolved) {
      spawnSync("git", ["-C", mainRoot, "worktree", "prune"], {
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
