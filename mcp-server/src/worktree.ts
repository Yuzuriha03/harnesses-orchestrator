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
  return createTempWorkspace(baseDir).worktree;
}

export function findGitRoot(baseDir: string): string | null {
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
  if (top.error || top.status !== 0 || !repoRoot) return null;
  return fs.realpathSync(repoRoot);
}

export function worktreeCwd(worktree: string, workdir?: string | null, root?: string): string {
  if (!workdir) return worktree;
  try {
    const source = fs.realpathSync(workdir);
    const repo = root ?? findGitRoot(source);
    if (!repo) return worktree;
    const relative = path.relative(repo, source);
    if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) {
      return worktree;
    }
    const dest = path.join(worktree, relative);
    if (fs.statSync(dest).isDirectory() && isStrictlyInsideDir(worktree, dest)) return dest;
  } catch {
    // The source may have moved or the directory may be untracked.
  }
  return worktree;
}

export function createTempWorkspace(baseDir: string): { worktree: string; cwd: string } {
  const repoRoot = findGitRoot(baseDir);
  if (!repoRoot) throw new Error(`worktree=true requires a Git repository (cwd: ${baseDir}).`);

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

  return { worktree: worktreeDir, cwd: worktreeCwd(worktreeDir, baseDir, repoRoot) };
}

function normalizePath(value: string): string {
  let resolved = path.resolve(value);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // Path may not exist; fall back to resolved lexical path.
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Normalized forward-slash path key for reference comparisons. */
export function normalizeWorktreePath(value: string | null | undefined): string {
  if (!value || !value.trim()) return "";
  let resolved = path.resolve(value);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // Best-effort.
  }
  let out = resolved.replace(/\\/g, "/");
  while (out.length > 1 && out.endsWith("/") && !/^[A-Za-z]:\/$/.test(out)) {
    out = out.slice(0, -1);
  }
  return process.platform === "win32" ? out.toLowerCase() : out;
}

function isStrictlyInsideDir(parentDir: string, childPath: string): boolean {
  const parent = normalizePath(parentDir);
  const child = normalizePath(childPath);
  if (child === parent) return false;
  const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return child.startsWith(prefix);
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
  // Resolve the real git-common-dir so mainWorkdir === worktree or inside worktree
  // (resumed/steered jobs) never trick us into comparing the worktree against itself.
  const commonDirRes = spawnSync(
    "git",
    [...SAFE_GIT_CONFIG_ARGS, "-C", resolved, "rev-parse", "--git-common-dir"],
    { encoding: "utf8", timeout: 10000, windowsHide: true },
  );
  if (commonDirRes.error || commonDirRes.status !== 0) return true;
  const commonDirRaw = (commonDirRes.stdout || "").trim();
  if (!commonDirRaw) return true;
  const commonDir = path.resolve(resolved, commonDirRaw);

  const isSameRepoMainRoot = (candidate: string | null | undefined): candidate is string => {
    if (!candidate || !candidate.trim()) return false;
    const cRoot = path.resolve(candidate);
    if (normalizePath(cRoot) === normalizePath(resolved)) return false;
    if (isStrictlyInsideDir(resolved, cRoot)) return false;
    if (!fs.existsSync(cRoot)) return false;
    const cd = spawnSync(
      "git",
      [...SAFE_GIT_CONFIG_ARGS, "-C", cRoot, "rev-parse", "--git-common-dir"],
      { encoding: "utf8", timeout: 10000, windowsHide: true },
    );
    if (cd.error || cd.status !== 0) return false;
    const cdPath = path.resolve(cRoot, (cd.stdout || "").trim());
    return normalizePath(cdPath) === normalizePath(commonDir);
  };

  let mainRoot: string | null = null;
  if (isSameRepoMainRoot(mainWorkdir)) {
    mainRoot = path.resolve(mainWorkdir!);
  } else {
    // `git worktree list --porcelain` lists the main worktree first.
    const listRes = spawnSync(
      "git",
      [...SAFE_GIT_CONFIG_ARGS, "-C", resolved, "worktree", "list", "--porcelain"],
      { encoding: "utf8", timeout: 10000, windowsHide: true },
    );
    if (!listRes.error && listRes.status === 0) {
      for (const line of (listRes.stdout || "").split(/\r?\n/)) {
        if (line.startsWith("worktree ")) {
          const p = line.slice("worktree ".length).trim();
          if (isSameRepoMainRoot(p)) {
            mainRoot = p;
            break;
          }
        }
      }
    }
    if (!mainRoot && path.basename(commonDir) === ".git") {
      const candidate = path.dirname(commonDir);
      if (isSameRepoMainRoot(candidate)) mainRoot = candidate;
    }
  }

  // Fail closed if the main repository root cannot be reliably established.
  if (!mainRoot) return true;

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
    mainHead.error ||
    mainHead.status !== 0 ||
    !mainSha ||
    wtHead.error ||
    wtHead.status !== 0 ||
    !wtSha
  ) {
    return true;
  }
  if (mainSha !== wtSha) {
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
