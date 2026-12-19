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
