import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  inspectPeerWorkspace, isSensitiveInspectPath,
  type InspectPeerRequest, type PeerInspectionTarget,
} from "../src/collab-inspect.ts";
import { redactTextSecrets } from "../src/history.ts";

const run = promisify(execFile);
async function git(dir: string, ...args: string[]) {
  const { stdout } = await run("git", ["-C", dir, "-c", "user.name=Peer", "-c", "user.email=peer@example.org",
    "-c", "core.autocrlf=false", ...args], {
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    windowsHide: true,
  });
  return stdout.trim();
}

function temp(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "inspect-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(dir: string, name: string, text: string | Buffer) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function pin(pinnedRoot: string, canonicalRepoRoot: string | null = null): PeerInspectionTarget {
  return {
    pinnedRoot, canonicalRepoRoot, repoSubdirPrefix: "", baseCommit: null,
    worktreeStatus: "available", ownedPaths: [],
  };
}

async function fixture(t: TestContext, detached = false) {
  const dir = temp(t);
  const main = path.join(dir, "main");
  const root = detached ? path.join(dir, "peer") : main;
  await git(dir, "init", "-q", main);
  write(main, "outside.txt", "main only\n");
  write(main, "src/a.txt", "old\n");
  write(main, "src/b.txt", "old\n");
  await git(main, "add", ".");
  await git(main, "commit", "-qm", "base");
  const baseCommit = await git(main, "rev-parse", "HEAD");
  if (detached) await git(main, "worktree", "add", "-q", "--detach", root);
  return { dir, main, root, target: { ...pin(root, main), baseCommit } };
}

function inspect(target: PeerInspectionTarget, mode: InspectPeerRequest["mode"],
                 options: Partial<InspectPeerRequest> = {}) {
  return inspectPeerWorkspace(target, { mode, redact: (s) => s, ...options });
}

test("detached peer merges committed, staged, unstaged and untracked changes", async (t) => {
  const { root, target } = await fixture(t, true);
  write(root, "src/a.txt", "ahead\n");
  await git(root, "commit", "-qam", "ahead");
  write(root, "src/staged.txt", "staged\n");
  await git(root, "add", "src/staged.txt");
  write(root, "src/b.txt", "unstaged\n");
  write(root, "new.txt", "first\nsecond\nthird\n");
  const status = await inspect(target, "status");
  assert.ok(status.ok, JSON.stringify(status));
  assert.equal(status.base_commit, target.baseCommit);
  assert.equal(status.head_commit, await git(root, "rev-parse", "HEAD"));
  assert.deepEqual(status.entries, [
    { path: "new.txt", status: "untracked" }, { path: "src/a.txt", status: "committed" },
    { path: "src/b.txt", status: "modified" }, { path: "src/staged.txt", status: "added" },
  ]);
  const diff = await inspect(target, "diff");
  assert.ok(diff.ok, JSON.stringify(diff));
  assert.match(diff.diff!, /\+first[\s\S]*\+ahead[\s\S]*\+unstaged[\s\S]*\+staged/);
  const read = await inspect(target, "read", { path: "new.txt", startLine: 2, maxLines: 1 });
  assert.deepEqual([read.content, read.start_line, read.end_line, read.total_lines, read.truncated],
    ["second", 2, 2, 3, true]);
  const first = await inspect(target, "status", { maxChars: 1 });
  const rest = await inspect(target, "status", { cursor: first.next_cursor! });
  assert.deepEqual([...first.entries!, ...rest.entries!], status.entries);
});

test("subdirectory scope and literal file and directory filters", async (t) => {
  const { root, target } = await fixture(t, true);
  const scoped = { ...target, pinnedRoot: path.join(root, "src"), repoSubdirPrefix: "src/" };
  write(root, "outside.txt", "out of scope\n");
  write(root, "src/a.txt", "within\n");
  await git(root, "commit", "-qam", "ahead");
  write(root, "src/dir/z.txt", "nested\n");
  write(root, "src/b.txt", "other\n");
  const status = await inspect(scoped, "status");
  assert.deepEqual(status.entries?.map((e) => e.path), ["a.txt", "b.txt", "dir/z.txt"]);
  const diff = await inspect(scoped, "diff", { paths: ["a.txt", "dir"] });
  assert.match(diff.diff!, /diff --git a\/a.txt b\/a.txt[\s\S]*within[\s\S]*nested/);
  assert.doesNotMatch(diff.diff!, /outside|out of scope|other/);
  assert.equal((await inspect(scoped, "diff", { path: "*.txt" })).diff, "");
  assert.equal((await inspect(scoped, "read", { path: "../outside.txt" })).error_code, "invalid_path");
  write(root, "src/.git", "gitdir: " + path.join(target.canonicalRepoRoot!, ".git") + "\n");
  assert.equal((await inspect(scoped, "status")).error_code, "unsafe_git_config");
});

test("only sensitive tracked changes cannot produce an unrestricted diff", async (t) => {
  const { root, target } = await fixture(t);
  for (const name of [".env", "secret.pem", "private_key.pem", "credentials.json"]) write(root, name, "hidden\n");
  await git(root, "add", ".");
  const status = await inspect(target, "status");
  assert.deepEqual(status.entries, []);
  assert.equal(status.filtered_sensitive_count, 4);
  const diff = await inspect(target, "diff");
  assert.equal(diff.diff, "");
  assert.equal(diff.filtered_sensitive_count, 4);
  for (const name of [".env", ".git/config", "private_key.pem", "credentials.json"]) {
    for (const mode of ["read", "diff"] as const) {
      assert.equal((await inspect(target, mode, { path: name })).error_code, "sensitive_path_blocked");
    }
  }
  for (const name of ["sub\\.GIT\\config", "./.aws/x", "x/id_ed25519.pub", "a.p12", "service-account1.json",
    "dir/.env.production", ".netrc", "private.key", "x.jks", "x.keystore"]) assert.ok(isSensitiveInspectPath(name));
  assert.equal(isSensitiveInspectPath("./src/app.ts"), false);
});

test("rename and deletion patches stay scoped alongside sensitive edits", async (t) => {
  const { root, target } = await fixture(t);
  await git(root, "mv", "outside.txt", "renamed.txt");
  fs.unlinkSync(path.join(root, "src/b.txt"));
  write(root, ".env", "hidden value\n");
  await git(root, "add", ".env");
  const status = await inspect(target, "status");
  assert.deepEqual(status.entries, [
    { path: "renamed.txt", status: "renamed" },
    { path: "src/b.txt", status: "deleted" },
  ]);
  assert.equal(status.filtered_sensitive_count, 1);
  const diff = await inspect(target, "diff");
  assert.match(diff.diff!, /-main only[\s\S]*\+main only[\s\S]*-old/);
  assert.doesNotMatch(diff.diff!, /\.env|hidden value/);
  assert.equal((await inspect(target, "diff", { path: "src/no-match" })).diff, "");
});

test("local command, filter, partial clone and worktree settings fail closed", async (t) => {
  const { root, target } = await fixture(t);
  for (const [key, value] of [
    ["filter.evil.clean", "false"], ["filter.evil.smudge", "false"], ["filter.evil.process", "false"],
    ["diff.external", "false"], ["diff.driver.textconv", "false"], ["diff.driver.command", "false"],
    ["core.fsmonitor", "true"], ["core.hooksPath", "."], ["remote.origin.promisor", "true"],
    ["extensions.partialClone", "origin"], ["core.worktree", "../.."], ["core.bare", "true"],
  ] as const) {
    const config = path.join(root, ".git", "config");
    await git(root, "config", "--file", config, key, value);
    assert.equal((await inspect(target, "status")).error_code, "unsafe_git_config", key);
    await git(root, "config", "--file", config, "--unset", key);
  }
  await git(root, "config", "core.fsmonitor", "false");
  assert.ok((await inspect(target, "status")).ok);
  write(root, ".git/extra", "[diff]\nexternal = false\n");
  await git(root, "config", "include.path", "extra");
  assert.equal((await inspect(target, "diff")).error_code, "unsafe_git_config");
});

test("linked worktree config is audited even under command overrides", async (t) => {
  const { root, main, target } = await fixture(t, true);
  await git(main, "config", "extensions.worktreeConfig", "true");
  await git(root, "config", "--worktree", "core.hooksPath", "hooks");
  assert.equal((await inspect(target, "diff")).error_code, "unsafe_git_config");
});

test("invalid paths, escaping links and sensitive link destinations", async (t) => {
  const { dir, root, target } = await fixture(t);
  write(dir, "external/leak.txt", "outside content");
  const kind = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(path.join(dir, "external"), path.join(root, "escape"), kind);
  write(root, ".aws/value", "protected content");
  fs.symlinkSync(path.join(root, ".aws"), path.join(root, "alias"), kind);
  for (const name of [undefined, "", "../x", "dir\\..\\x", "C:thing", "\\x", "/x", "a\0b", "a\nb", "escape/leak.txt"]) {
    assert.equal((await inspect(target, "read", { path: name })).error_code, "invalid_path", name);
  }
  assert.equal((await inspect(target, "read", { path: "alias/value" })).error_code, "sensitive_path_blocked");
  assert.equal((await inspect(target, "diff", { paths: ["src", "escape/leak.txt"] })).error_code, "invalid_path");
  const diff = await inspect(target, "diff");
  assert.ok(diff.ok);
  assert.doesNotMatch(diff.diff!, /outside content|protected content/);
});

test("binary untracked file has only a marker in diff", async (t) => {
  const { root, target } = await fixture(t);
  write(root, "image.bin", Buffer.from("abc\0data"));
  assert.equal((await inspect(target, "read", { path: "image.bin" })).error_code, "binary_file");
  const diff = await inspect(target, "diff");
  assert.match(diff.diff!, /Binary files \/dev\/null and b\/image.bin differ/);
  assert.doesNotMatch(diff.diff!, /abc/);
});

test("diff markers preserve redaction of standalone credentials on deleted and added lines", async t => {
  const { root, target } = await fixture(t);
  const token = "sk-proj-" + "A".repeat(24);
  const redact = (text: string) => redactTextSecrets(text, []);
  for (const prefix of ["sk-proj-", "sk-ant-", "sk-", "AIza"]) {
    const value = prefix + "A".repeat(24);
    assert.equal(redact("-" + value + "\n+" + value + "\nfoo-" + value),
      "-[REDACTED]\n+[REDACTED]\nfoo-" + value);
  }
  write(root, "tracked.txt", token + "\n");
  await git(root, "add", "tracked.txt");
  await git(root, "commit", "-qm", "tracked fixture");
  target.baseCommit = await git(root, "rev-parse", "HEAD");
  write(root, "tracked.txt", "replacement\n");
  write(root, "extra.txt", "first\n" + token + "\n");
  const standalone = (line: string) => line === token ? "[REDACTED]" : line;
  for (const filter of [redact, standalone]) {
    const result = await inspect(target, "diff", { redact: filter });
    assert.ok(result.ok, result.error);
    assert.ok(!result.diff!.includes(token));
    assert.match(result.diff!, /^-\[REDACTED\]$/m);
    assert.match(result.diff!, /^\+\[REDACTED\]$/m);
    assert.match(result.diff!, /^--- a\/tracked.txt$/m);
  }
});

test("redaction precedes clipping and cursors reconstruct the exact redacted diff", async (t) => {
  const { root, target } = await fixture(t);
  const value = "do-not-expose-this-value";
  const redact = (s: string) => redactTextSecrets(s, [value]);
  write(root, "a.txt", "prefix " + value + " suffix\n");
  write(root, "src/b.txt", "tracked " + value + "\n" + "x".repeat(120) + "\n");
  const read = await inspect(target, "read", { path: "a.txt", redact, maxChars: 10 });
  assert.equal(read.content, "prefix [RE");
  const full = await inspect(target, "diff", { redact });
  assert.equal(full.diff!.split("[REDACTED]").length, 3);
  const maxChars = full.diff!.indexOf("[REDACTED]") + 4;
  let cursor: string | undefined;
  let combined = "";
  let pages = 0;
  do {
    const page = await inspect(target, "diff", { redact, maxChars, cursor });
    assert.ok(page.ok && page.diff && page.diff.length <= maxChars);
    assert.doesNotMatch(page.diff, /do-no|expose|this-value/);
    combined += page.diff;
    cursor = page.next_cursor ?? undefined;
    assert.equal(page.truncated, Boolean(cursor));
    assert.ok(++pages < 10);
  } while (cursor);
  assert.ok(pages >= 3);
  assert.equal(combined, full.diff);
  assert.equal((await inspect(target, "diff", { cursor: "bad" })).error_code, "inspect_failed");
});

test("removed, pruned and missing peers never fall back to the main repository", async (t) => {
  const { root, target } = await fixture(t, true);
  for (const worktreeStatus of ["removed", "pruned", "missing"] as const) {
    for (const mode of ["read", "diff", "status"] as const) {
      const result = await inspect({ ...target, worktreeStatus }, mode, { path: "outside.txt" });
      assert.equal(result.error_code, "peer_worktree_unavailable");
      assert.equal(result.truncated, false);
      assert.equal(result.worktree_status, worktreeStatus);
    }
  }
  const missing = { ...target, pinnedRoot: path.join(root, "missing") };
  assert.equal((await inspect(missing, "read", { path: "outside.txt" })).error_code, "peer_worktree_unavailable");
});

test("plain directory, read bounds, cancellation and unborn HEAD", async (t) => {
  const root = temp(t);
  const target = pin(root);
  write(root, "lines", "x\n".repeat(600));
  const status = await inspect(target, "status");
  assert.equal(status.is_git_repo, false);
  assert.deepEqual(status.entries, []);
  assert.equal((await inspect(target, "diff")).error_code, "not_a_git_repo");
  assert.equal((await inspect(target, "read", { path: "lines", maxLines: 700 })).end_line, 500);
  assert.equal((await inspect(target, "read", { path: "missing" })).error_code, "file_not_found");
  assert.equal((await inspect(target, "status", { signal: AbortSignal.abort() })).error_code, "inspect_failed");
  await git(root, "init", "-q");
  await git(root, "add", "lines");
  const diff = await inspect({ ...target, baseCommit: "deadbee" }, "diff");
  assert.equal(diff.base_commit, null);
  assert.equal(diff.head_commit, null);
  assert.match(diff.diff!, /\+x/);
});

test("all modes reject .git roots, aliases, and bare repository administration directories", async t => {
  const { root, dir } = await fixture(t);
  const admin = path.join(root, ".git");
  const bare = path.join(dir, "bare");
  await git(dir, "init", "--bare", "-q", bare);
  const alias = path.join(dir, "alias");
  fs.symlinkSync(admin, alias, process.platform === "win32" ? "junction" : "dir");
  const nested = path.join(dir, "nested", ".GiT", "subdir");
  fs.mkdirSync(nested, { recursive: true });
  for (const pinned of [admin, alias, bare, nested]) {
    for (const mode of ["read", "status", "diff"] as const) {
      const result = await inspect(pin(pinned), mode, { path: "HEAD" });
      assert.equal(result.ok, false);
      assert.equal(result.error_code, "invalid_path");
      assert.equal(result.content, undefined);
    }
  }
  const separate = path.join(dir, "metadata");
  await git(dir, "init", "-q", "--separate-git-dir=" + separate, path.join(dir, "work"));
  const inside = path.join(separate, "refs");
  write(inside, "private", "hidden");
  assert.equal((await inspect(pin(inside), "read", { path: "private" })).error_code, "invalid_path");
});

test("redaction sees beyond the byte cap and capped untracked diffs stay truncated", async t => {
  const { root, target } = await fixture(t);
  const secret = "UNIQUE_BOUNDARY_PREFIX_private_suffix";
  const prefix = "UNIQUE_BOUNDARY_PREFIX";
  const limit = 1024 * 1024;
  const padding = "x".repeat(limit - prefix.length - 1);
  const name = "boundary.txt";
  write(root, name, padding + "\n" + secret + "\n");
  const seen: boolean[] = [];
  const redact = (text: string) => {
    seen.push(text.includes(secret));
    return text.replace(padding, "safe").replace(secret, "[REDACTED]");
  };
  const read = await inspect(target, "read", { path: name, startLine: 2, redact });
  assert.equal(read.ok, true);
  assert.equal(read.truncated, true);
  assert.ok(!read.content?.includes(prefix));
  assert.equal(seen[0], true);
  const diff = await inspect(target, "diff", { path: name, redact });
  assert.equal(diff.ok, true);
  assert.equal(diff.truncated, true);
  assert.equal(diff.next_cursor, null);
  assert.match(diff.diff!, /\+safe/);
  assert.ok(!diff.diff?.includes(prefix));
  const unredacted = await inspect(target, "read", { path: name, startLine: 2 });
  assert.equal(unredacted.content, "");
});

test("large reads are bounded and oversized Git output fails without returning a partial patch", async (t) => {
  const { root, target } = await fixture(t);
  write(root, "src/a.txt", "x".repeat(9 * 1024 * 1024));
  const read = await inspect(target, "read", { path: "src/a.txt", maxChars: 100000 });
  assert.equal(read.content?.length, 48000);
  assert.equal(read.truncated, true);
  const diff = await inspect(target, "diff");
  assert.equal(diff.error_code, "inspect_failed");
  assert.equal(diff.diff, undefined);
  const controller = new AbortController();
  const pending = inspect(target, "status", { signal: controller.signal });
  controller.abort();
  assert.equal((await pending).error_code, "inspect_failed");
});
