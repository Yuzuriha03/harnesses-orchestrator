import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  DSH_RESUME_SESSION_REQUIRED_ERROR,
  DshStreamParser,
  buildDshArgs,
  buildDshOverlayYaml,
  findDshCommand,
  parseDshModelSpec,
  resolveDshWorktreeAddDir,
} from "../src/backends/dsh.ts";
import { prepareExec, prepareResume } from "../src/exec.ts";
import { probeHarness } from "../src/probe.ts";
import { runPreparedJob } from "../src/runner.ts";
import { JobManager } from "../src/jobs.ts";
import {
  DEFAULT_HARNESSES,
  DEFAULT_MODELS,
  defaultUserConfig,
  validateUserConfig,
  type HarnessConfig,
  type UserConfig,
} from "../src/user-config.ts";
import type {
  EventKind,
  PreparedRun,
  StreamSink,
  TokenUsage,
} from "../src/types.ts";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(filePath: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

class FakeSink implements StreamSink {
  events: Array<{ kind: EventKind; title: string; text: string }> = [];
  activities: string[] = [];
  sessionId: string | null = null;
  usage: TokenUsage | null = null;

  addEvent(kind: EventKind, title: string, text: string): void {
    this.events.push({ kind, title, text });
  }
  updateActivity(text: string): void {
    this.activities.push(text);
  }
  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }
  setUsage(usage: TokenUsage): void {
    this.usage = { ...usage };
  }
}

function createInstallLayout(root: string): {
  exe: string;
  asar: string;
  cliJs: string;
} {
  const exeName =
    process.platform === "win32"
      ? "DeepSeek Harness.exe"
      : process.platform === "darwin"
        ? path.join("Contents", "MacOS", "DeepSeek Harness")
        : "DeepSeek Harness";
  const exe = path.join(root, exeName);
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, "stub", "utf8");
  const asar =
    process.platform === "darwin"
      ? path.join(root, "Contents", "Resources", "app.asar")
      : path.join(root, "resources", "app.asar");
  fs.mkdirSync(path.dirname(asar), { recursive: true });
  fs.writeFileSync(asar, "asar-stub", "utf8");
  const cliJs = path.join(
    asar,
    "dsh",
    "node_modules",
    "@deepseek-ai",
    "dsh-desktop-host",
    "lib",
    "cli.js",
  );
  return { exe: path.resolve(exe), asar: path.resolve(asar), cliJs };
}

function makeDshConfig(
  command: string,
  env?: Record<string, string>,
  extraArgs: string[] = ["--dsh-extra"],
): UserConfig {
  const config = defaultUserConfig({});
  config.harnesses.dsh = {
    id: "dsh",
    type: "dsh",
    displayName: "DeepSeek Harness",
    enabled: true,
    command,
    env,
    extraArgs,
  };
  return validateUserConfig(config);
}

test("dsh defaults and model profile are registered", () => {
  assert.equal(DEFAULT_HARNESSES.dsh?.type, "dsh");
  assert.equal(DEFAULT_HARNESSES.dsh?.displayName, "DeepSeek Harness");
  assert.equal(DEFAULT_HARNESSES.dsh?.enabled, false);

  const profile = DEFAULT_MODELS.find(
    (entry) => entry.id === "dsh-default",
  );
  assert.ok(profile);
  assert.equal(profile?.label, "DSH · DeepSeek Chat");
  assert.equal(profile?.harness, "dsh");
  assert.equal(profile?.model, "deepseek-official/deepseek-chat");
  assert.deepEqual(profile?.aliases, ["dsh-default", "dsh-chat"]);
  assert.equal(profile?.role, "both");
  assert.deepEqual(profile?.supportedEfforts, ["low", "medium", "high", "max"]);
  assert.equal(profile?.defaultEffort, "high");

  const config = defaultUserConfig({});
  assert.equal(config.harnesses.dsh?.enabled, false);
  assert.deepEqual(validateUserConfig(config), config);
});

test("parseDshModelSpec splits on the first slash and handles default/empty", () => {
  assert.deepEqual(parseDshModelSpec("magpie/group/deepseek-v4.1-flash-1214"), {
    provider: "magpie",
    model: "group/deepseek-v4.1-flash-1214",
  });
  assert.deepEqual(parseDshModelSpec("deepseek-official/deepseek-flash"), {
    provider: "deepseek-official",
    model: "deepseek-flash",
  });
  assert.deepEqual(parseDshModelSpec("deepseek-flash"), {
    provider: "deepseek-official",
    model: "deepseek-flash",
  });
  assert.equal(parseDshModelSpec("default"), null);
  assert.equal(parseDshModelSpec("DEFAULT"), null);
  assert.equal(parseDshModelSpec(""), null);
  assert.equal(parseDshModelSpec("   "), null);
  assert.equal(parseDshModelSpec(undefined), null);
});

test("findDshCommand resolves explicit app binaries, scripts, and PATH/install layouts", () => {
  const dir = tmpDir("harnesses-dsh-find-");
  try {
    // Explicit script/non-Electron executable is spawned directly.
    const script = path.join(dir, "mock-dsh.mjs");
    fs.writeFileSync(script, "#!/usr/bin/env node\n", "utf8");
    const scriptResolved = findDshCommand({}, script);
    assert.deepEqual(scriptResolved.command, [
      path.resolve(process.execPath),
      path.resolve(script),
    ]);
    assert.equal(scriptResolved.resolvedPath, path.resolve(script));
    assert.equal(scriptResolved.env, undefined);
    assert.deepEqual(
      findDshCommand({ DSH_CLI_PATH: script }).command,
      scriptResolved.command,
    );
    for (const ext of ["js", "cjs"]) {
      const jsScript = path.join(dir, `mock-dsh.${ext}`);
      fs.writeFileSync(jsScript, "module.exports = {};\n", "utf8");
      assert.deepEqual(findDshCommand({}, jsScript).command, [
        path.resolve(process.execPath),
        path.resolve(jsScript),
      ]);
    }

    // Explicit DeepSeek Harness executable resolves sibling app.asar.
    const layout = createInstallLayout(path.join(dir, "explicit"));
    const appResolved = findDshCommand({}, layout.exe);
    assert.deepEqual(
      findDshCommand({}, { command: layout.exe }).command,
      appResolved.command,
    );
    assert.deepEqual(appResolved.command, [
      layout.exe,
      "--expose-internals",
      layout.cliJs,
    ]);
    assert.equal(appResolved.resolvedPath, layout.exe);
    assert.deepEqual(appResolved.env, { ELECTRON_RUN_AS_NODE: "1" });
    assert.equal(
      appResolved.command.some((arg) => /cmd\.exe$/i.test(arg)),
      false,
    );

    if (process.platform === "win32") {
      // Bundled dsh.cmd unwraps to Electron-as-Node without invoking cmd.exe.
      const cmdLayout = createInstallLayout(
        path.join(dir, "cmd-install"),
      );
      const cmdPath = path.join(
        path.dirname(cmdLayout.exe),
        "resources",
        "runtime",
        "cli",
        "bin",
        "dsh.cmd",
      );
      fs.mkdirSync(path.dirname(cmdPath), { recursive: true });
      fs.writeFileSync(cmdPath, "@echo off\r\necho unsafe\r\n", "utf8");

      for (const resolved of [
        findDshCommand({ PATH: path.dirname(cmdPath) }),
        findDshCommand({}, cmdPath),
      ]) {
        assert.deepEqual(resolved.command, [
          cmdLayout.exe,
          "--expose-internals",
          cmdLayout.cliJs,
        ]);
        assert.deepEqual(resolved.env, { ELECTRON_RUN_AS_NODE: "1" });
        assert.equal(
          resolved.command.some(
            (arg) => /cmd\.exe$/i.test(arg) || /\.cmd$/i.test(arg),
          ),
          false,
        );
      }

      // Auto-discovery from mocked LOCALAPPDATA default install location.
      const localAppData = path.join(dir, "localappdata");
      const autoRoot = path.join(
        localAppData,
        "Programs",
        "DeepSeek Harness",
      );
      const autoLayout = createInstallLayout(autoRoot);
      const autoResolved = findDshCommand({
        LOCALAPPDATA: localAppData,
        PATH: "",
        ProgramFiles: path.join(dir, "no-program-files"),
      });
      assert.deepEqual(autoResolved.command, [
        autoLayout.exe,
        "--expose-internals",
        autoLayout.cliJs,
      ]);
      assert.deepEqual(autoResolved.env, { ELECTRON_RUN_AS_NODE: "1" });
    } else {
      // PATH lookup on POSIX discovers standalone dsh.
      const binDir = path.join(dir, "bin");
      fs.mkdirSync(binDir, { recursive: true });
      const standalone = path.join(binDir, "dsh");
      fs.writeFileSync(standalone, "#!/bin/sh\necho dsh\n", "utf8");
      fs.chmodSync(standalone, 0o755);
      const pathResolved = findDshCommand({ PATH: binDir });
      assert.deepEqual(pathResolved.command, [path.resolve(standalone)]);
    }

    assert.throws(
      () => findDshCommand({}, path.join(dir, "missing-dsh")),
      /Could not locate DeepSeek Harness CLI/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildDshOverlayYaml opt-in credentials/providers, safely copies only llm-pi-ai, and quotes scalars", () => {
  const dir = tmpDir("harnesses-dsh-overlay-");
  try {
    const dshHome = path.join(dir, "dsh-home");
    const desktopDir = path.join(dshHome, "profiles", "desktop");
    fs.mkdirSync(desktopDir, { recursive: true });
    const credentialMarker = "local-credential-secret-marker";
    fs.writeFileSync(
      path.join(dshHome, ".credentials.yaml"),
      `secret: ${credentialMarker}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(desktopDir, "cordis.patch.yml"),
      [
        "- id: desktop-ui",
        "  config:",
        "    theme: dark",
        "- id: remote-access",
        "  config:",
        "    enabled: true",
        "- id: llm-pi-ai",
        "  config:",
        "    providers:",
        "      - id: public-provider",
        '        baseUrl: "https://example.test"',
        "        token: !!js/process.env.SECRET_TOKEN",
        "- id: trailing-entry",
        "  config:",
        "    keep: false",
      ].join("\n"),
      "utf8",
    );

    const env = { DSH_HOME: dshHome };
    const defaults = buildDshOverlayYaml({
      model: "public-provider/group/model-x",
      effort: "max",
      env,
    });
    assert.ok(!defaults.includes("- id: credentials"));
    assert.ok(!defaults.includes("- id: llm-pi-ai"));
    assert.ok(defaults.includes("- id: agent-default-model"));

    const envOptIn = buildDshOverlayYaml({
      model: "default",
      env: {
        ...env,
        DSH_HEADLESS_LOCAL_CREDENTIALS: "1",
        DSH_HEADLESS_INHERIT_DESKTOP_PROVIDERS: "1",
      },
    });
    assert.ok(envOptIn.includes("- id: credentials\n  disabled: false"));
    assert.ok(envOptIn.includes("- id: llm-pi-ai"));

    const yaml = buildDshOverlayYaml({
      model: "public-provider/group/model-x",
      effort: "max",
      env,
      inheritLocalCredentials: true,
      inheritDesktopProviders: true,
    });
    assert.ok(yaml.includes("- id: credentials\n  disabled: false"));
    assert.ok(yaml.includes("- id: llm-pi-ai"));
    assert.ok(yaml.includes('baseUrl: "https://example.test"'));
    assert.ok(!yaml.includes("desktop-ui"));
    assert.ok(!yaml.includes("remote-access"));
    assert.ok(!yaml.includes("trailing-entry"));
    assert.ok(!yaml.includes("!!js"));
    assert.ok(!yaml.includes("SECRET_TOKEN"));
    assert.ok(!yaml.includes(credentialMarker));
    assert.ok(
      yaml.includes(
        [
          "- id: agent-default-model",
          "  config:",
          '    provider: "public-provider"',
          '    model: "group/model-x"',
          '    reasoningEffort: "max"',
        ].join("\n"),
      ),
    );

    // Quoted IDs and multi-line !!js blocks are handled safely.
    fs.writeFileSync(
      path.join(desktopDir, "cordis.patch.yml"),
      [
        '- id: "llm-pi-ai" # double quoted with comment',
        "  config:",
        "    providers:",
        "      - id: public-provider",
        "        apiKey: !!js/function >",
        "          function () {",
        "            return process.env.DEEP_SECRET;",
        "          }",
        '        baseUrl: "https://quoted.test"',
        "- id: 'ignored-neighbor'",
        "  config:",
        "    skip: true",
      ].join("\n"),
      "utf8",
    );
    const doubleQuoted = buildDshOverlayYaml({
      model: "default",
      env,
      inheritDesktopProviders: true,
    });
    assert.ok(doubleQuoted.includes('- id: "llm-pi-ai"'));
    assert.ok(doubleQuoted.includes('baseUrl: "https://quoted.test"'));
    assert.ok(!doubleQuoted.includes("DEEP_SECRET"));
    assert.ok(!doubleQuoted.includes("function ()"));
    assert.ok(!doubleQuoted.includes("!!js"));
    assert.ok(!doubleQuoted.includes("ignored-neighbor"));

    fs.writeFileSync(
      path.join(desktopDir, "cordis.patch.yml"),
      [
        "- id: 'llm-pi-ai'  ",
        "  config:",
        "    providers:",
        "      - id: deepseek-official",
        "- id: 'llm-pi-ai-extra'",
        "  config:",
        "    shouldNotAppear: true",
      ].join("\n"),
      "utf8",
    );
    const singleQuoted = buildDshOverlayYaml({
      model: "default",
      env,
      inheritDesktopProviders: true,
    });
    assert.ok(singleQuoted.includes("- id: 'llm-pi-ai'"));
    assert.ok(singleQuoted.includes("deepseek-official"));
    assert.ok(!singleQuoted.includes("shouldNotAppear"));

    const bare = buildDshOverlayYaml({
      model: "deepseek-chat",
      effort: "",
      env,
    });
    assert.ok(bare.includes('provider: "deepseek-official"'));
    assert.ok(bare.includes('model: "deepseek-chat"'));
    assert.ok(!bare.includes("reasoningEffort"));

    const defaultModel = buildDshOverlayYaml({
      model: "default",
      effort: "high",
      env,
      inheritLocalCredentials: true,
      inheritDesktopProviders: true,
    });
    assert.ok(!defaultModel.includes("agent-default-model"));

    const noCredentials = buildDshOverlayYaml({
      model: "default",
      env,
      inheritLocalCredentials: false,
      inheritDesktopProviders: true,
    });
    assert.ok(!noCredentials.includes("- id: credentials"));
    assert.ok(noCredentials.includes("llm-pi-ai"));

    const noProviders = buildDshOverlayYaml({
      model: "default",
      env,
      inheritLocalCredentials: true,
      inheritDesktopProviders: false,
    });
    assert.ok(noProviders.includes("- id: credentials"));
    assert.ok(!noProviders.includes("llm-pi-ai"));

    const injected = buildDshOverlayYaml({
      model: 'evil"\n- id: pwn/group/model',
      effort: 'max"\n- id: injected',
      env,
    });
    const lines = injected.split("\n");
    assert.ok(!lines.includes("- id: pwn"));
    assert.ok(!lines.includes("- id: injected"));
    assert.ok(injected.includes('provider: "evil\\"\\n- id: pwn"'));
    assert.ok(injected.includes('model: "group/model"'));
    assert.ok(
      injected.includes('reasoningEffort: "max\\"\\n- id: injected"'),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildDshOverlayYaml expands ~ in DSH_HOME against USERPROFILE/HOME", () => {
  const home = tmpDir("harnesses-dsh-tilde-home-");
  try {
    const dshHome = path.join(home, ".dsh-work");
    const desktopDir = path.join(dshHome, "profiles", "desktop");
    fs.mkdirSync(desktopDir, { recursive: true });
    fs.writeFileSync(
      path.join(desktopDir, "cordis.patch.yml"),
      [
        "- id: llm-pi-ai",
        "  config:",
        "    providers:",
        "      custom:",
        "        models:",
        "          - id: tilde-model",
        "",
      ].join("\n"),
      "utf8",
    );
    const env = {
      USERPROFILE: home,
      HOME: home,
      DSH_HOME: "~/.dsh-work",
      DSH_HEADLESS_INHERIT_DESKTOP_PROVIDERS: "true",
    };
    const yaml = buildDshOverlayYaml({ env, model: "default" });
    assert.ok(yaml.includes("- id: llm-pi-ai"));
    assert.ok(yaml.includes("tilde-model"));

    const windowsSepYaml = buildDshOverlayYaml({
      env: { ...env, DSH_HOME: "~\\.dsh-work" },
      inheritDesktopProviders: true,
      model: "default",
    });
    assert.ok(windowsSepYaml.includes("tilde-model"));

    const homeOnlyYaml = buildDshOverlayYaml({
      env: { USERPROFILE: home, DSH_HOME: "~" },
      inheritDesktopProviders: true,
      model: "default",
    });
    assert.ok(!homeOnlyYaml.includes("tilde-model"));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("buildDshArgs supports all sandbox modes, add-dir, resume, extraArgs, and rejects missing resume session", () => {
  for (const sandbox of [
    "read-only",
    "workspace-write",
    "danger-full-access",
  ] as const) {
    const args = buildDshArgs({
      patchFile: "/tmp/patch.yml",
      sandbox,
      addDirs: ["/repo/.git", " /extra "],
      resume: true,
      sessionId: "dsh-session-1",
      extraArgs: ["--extra", "value"],
    });
    assert.deepEqual(args, [
      "--profile",
      "headless",
      "--patch",
      "/tmp/patch.yml",
      "--json",
      "--permission-mode",
      sandbox,
      "--approval-policy",
      "never",
      "--add-dir",
      "/repo/.git",
      "--add-dir",
      " /extra ",
      "--session-id",
      "dsh-session-1",
      "--extra",
      "value",
      "-",
    ]);
    assert.equal(args[args.length - 1], "-");
  }

  const nonResume = buildDshArgs({
    patchFile: "patch.yml",
    sandbox: "read-only",
  });
  assert.equal(nonResume.includes("--session-id"), false);
  assert.equal(nonResume[nonResume.length - 1], "-");

  assert.throws(
    () => buildDshArgs({ patchFile: "p.yml", sandbox: "read-only", resume: true }),
    new RegExp(DSH_RESUME_SESSION_REQUIRED_ERROR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );
  assert.throws(
    () =>
      buildDshArgs({
        patchFile: "p.yml",
        sandbox: "read-only",
        resume: true,
        sessionId: "   ",
      }),
    /session_id/,
  );
  assert.throws(
    () => buildDshArgs({ patchFile: "p.yml", sandbox: "unsupported" }),
    /does not support sandbox/,
  );
});

test("DshStreamParser handles full JSONL stream, sums multi-step usage, and records errors", () => {
  const sink = new FakeSink();
  const parser = new DshStreamParser(sink);

  parser.feedLine(
    JSON.stringify({
      type: "session",
      sessionId: "dsh-session-1",
      cwd: "/tmp/work",
    }),
  );
  assert.equal(parser.sessionId, "dsh-session-1");
  assert.equal(sink.sessionId, "dsh-session-1");
  assert.ok(sink.activities.some((text) => text.includes("dsh-session-1")));

  parser.feedLine(
    JSON.stringify({ type: "status", phase: "turn_start", turn: 1 }),
  );
  parser.feedLine(
    JSON.stringify({
      type: "status",
      phase: "step_start",
      turn: 1,
      step: 1,
    }),
  );
  parser.feedLine(
    JSON.stringify({
      type: "status",
      phase: "step_end",
      turn: 1,
      step: 1,
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 2,
        reasoningTokens: 1,
        totalTokens: 16,
      },
    }),
  );
  assert.deepEqual(parser.usage, {
    input_tokens: 10,
    output_tokens: 5,
    cache_read_tokens: 2,
    reasoning_tokens: 1,
    total_tokens: 16,
  });
  assert.deepEqual(sink.usage, parser.usage);

  parser.feedLine(
    JSON.stringify({
      type: "status",
      phase: "step_end",
      turn: 1,
      step: 2,
      usage: {
        input_tokens: 20,
        output_tokens: 7,
        cache_read_tokens: 3,
        reasoning_tokens: 2,
        total_tokens: 30,
      },
    }),
  );
  assert.deepEqual(parser.usage, {
    input_tokens: 30,
    output_tokens: 12,
    cache_read_tokens: 5,
    reasoning_tokens: 3,
    total_tokens: 46,
  });
  assert.deepEqual(sink.usage, parser.usage);

  parser.feedLine(
    JSON.stringify({
      type: "status",
      phase: "turn_end",
      turn: 1,
      reason: { kind: "completed" },
    }),
  );

  parser.feedLine(JSON.stringify({ type: "thinking", text: "pondering" }));
  assert.ok(
    sink.events.some(
      (event) =>
        event.kind === "thinking" &&
        event.title === "Thinking" &&
        event.text === "pondering",
    ),
  );
  assert.ok(sink.activities.includes("Thinking..."));

  parser.feedLine(JSON.stringify({ type: "text", text: "partial answer" }));
  assert.equal(parser.finalMessage, "partial answer");
  assert.equal(
    sink.events.filter((event) => event.kind === "message").length,
    1,
  );
  parser.feedLine(JSON.stringify({ type: "text", text: "partial answer" }));
  assert.equal(
    sink.events.filter((event) => event.kind === "message").length,
    1,
  );

  parser.feedLine(
    JSON.stringify({
      type: "tool_call",
      callId: "call-1",
      tool: "read",
      input: { path: "src/a.ts" },
    }),
  );
  const toolCall = sink.events.find(
    (event) => event.kind === "tool_call" && event.title === "Tool call: read",
  );
  assert.ok(toolCall);
  assert.ok(toolCall?.text.includes("src/a.ts"));

  parser.feedLine(
    JSON.stringify({
      type: "tool_result",
      callId: "call-1",
      status: "completed",
      result: { content: [{ type: "text", text: "file data" }] },
    }),
  );
  const toolResult = sink.events.find(
    (event) =>
      event.kind === "tool_result" && event.title === "Tool result: read",
  );
  assert.ok(toolResult);
  assert.ok(toolResult?.text.includes("file data"));

  parser.feedLine(
    JSON.stringify({
      type: "tool_call",
      callId: "call-2",
      tool: "bash",
      input: { command: "false" },
    }),
  );
  parser.feedLine(
    JSON.stringify({
      type: "tool_result",
      callId: "call-2",
      status: "error",
      error: { message: "boom" },
    }),
  );
  const toolError = sink.events.find(
    (event) =>
      event.kind === "tool_result" && event.title === "Tool error: bash",
  );
  assert.ok(toolError);
  assert.equal(toolError?.text, "boom");

  parser.feedLine(
    JSON.stringify({
      type: "final",
      sessionId: "dsh-session-2",
      reason: { kind: "completed" },
      text: "all done",
    }),
  );
  assert.equal(parser.sessionId, "dsh-session-2");
  assert.equal(parser.finalMessage, "all done");
  assert.equal(parser.error, "");
  assert.ok(
    sink.events.some(
      (event) => event.kind === "message" && event.text === "all done",
    ),
  );

  // Transient turn errors are cleared by completion, then final error wins.
  const errorSink = new FakeSink();
  const errorParser = new DshStreamParser(errorSink);
  errorParser.feedLine(
    JSON.stringify({
      type: "status",
      phase: "turn_end",
      turn: 1,
      reason: { kind: "error", code: "E_AUTH", message: "bad key" },
    }),
  );
  assert.equal(errorParser.error, "E_AUTH: bad key");
  errorParser.feedLine(
    JSON.stringify({
      type: "status",
      phase: "turn_end",
      turn: 2,
      reason: { kind: "completed" },
    }),
  );
  assert.equal(errorParser.error, "");
  errorParser.feedLine(
    JSON.stringify({
      type: "final",
      sessionId: "dsh-err",
      reason: { kind: "error", error: { message: "final boom" } },
      text: "partial",
    }),
  );
  assert.equal(errorParser.error, "final boom");

  const cancelledSink = new FakeSink();
  const cancelledParser = new DshStreamParser(cancelledSink);
  cancelledParser.feedLine(
    JSON.stringify({
      type: "final",
      reason: { kind: "cancelled", message: "stopped early" },
      text: "cancelled output",
    }),
  );
  assert.equal(cancelledParser.error, "stopped early");

  const fatalSink = new FakeSink();
  const fatalParser = new DshStreamParser(fatalSink);
  fatalParser.feedLine(
    JSON.stringify({ type: "error", message: "top-level fatal" }),
  );
  assert.equal(fatalParser.error, "top-level fatal");
  assert.ok(
    fatalSink.events.some(
      (event) => event.kind === "error" && event.text === "top-level fatal",
    ),
  );

  // A pending terminal turn_end error is emitted once in finalize().
  const pendingSink = new FakeSink();
  const pendingParser = new DshStreamParser(pendingSink);
  pendingParser.feedLine(
    JSON.stringify({
      type: "status",
      phase: "turn_end",
      turn: 1,
      reason: { kind: "error", code: "E_PENDING", message: "pending fail" },
    }),
  );
  assert.equal(pendingParser.error, "E_PENDING: pending fail");
  assert.equal(
    pendingSink.events.filter((event) => event.kind === "error").length,
    0,
  );
  pendingParser.finalize();
  const pendingErrors = pendingSink.events.filter(
    (event) => event.kind === "error",
  );
  assert.equal(pendingErrors.length, 1);
  assert.equal(pendingErrors[0]?.text, "E_PENDING: pending fail");
  pendingParser.finalize();
  assert.equal(
    pendingSink.events.filter((event) => event.kind === "error").length,
    1,
    "finalize must not double-emit an already emitted error",
  );

  // final + finalize dedupes error events as well.
  const finalErrSink = new FakeSink();
  const finalErrParser = new DshStreamParser(finalErrSink);
  finalErrParser.feedLine(
    JSON.stringify({
      type: "final",
      reason: { kind: "error", message: "already emitted" },
      text: "partial",
    }),
  );
  assert.equal(
    finalErrSink.events.filter((event) => event.kind === "error").length,
    1,
  );
  finalErrParser.finalize();
  assert.equal(
    finalErrSink.events.filter((event) => event.kind === "error").length,
    1,
  );

  // A completed final clears a pending turn error before finalize.
  const clearedSink = new FakeSink();
  const clearedParser = new DshStreamParser(clearedSink);
  clearedParser.feedLine(
    JSON.stringify({
      type: "status",
      phase: "turn_end",
      turn: 1,
      reason: { kind: "error", message: "transient" },
    }),
  );
  clearedParser.feedLine(
    JSON.stringify({
      type: "final",
      reason: { kind: "completed" },
      text: "recovered",
    }),
  );
  clearedParser.finalize();
  assert.equal(clearedParser.error, "");
  assert.equal(
    clearedSink.events.filter((event) => event.kind === "error").length,
    0,
  );
});

test("prepareExec/prepareResume wire dsh args, resolved env, worktree add-dir, and resume validation", () => {
  const dir = tmpDir("harnesses-dsh-exec-");
  try {
    const script = path.join(dir, "mock-dsh.mjs");
    fs.writeFileSync(script, "#!/usr/bin/env node\n", "utf8");
    const patchFile = path.join(dir, "dsh-patch.yml");
    const config = makeDshConfig(script, { CUSTOM_TOKEN: "1" });

    const prep = prepareExec(
      {
        prompt: "hello dsh",
        harness: "dsh",
        model: "dsh-default",
        sandbox: "workspace-write",
      },
      {},
      config,
    );
    assert.equal(prep.backend, "dsh");
    assert.equal(prep.harness_id, "dsh");
    assert.equal(prep.model, "deepseek-official/deepseek-chat");
    assert.equal(prep.reasoning_effort, "high");
    assert.equal(prep.promptMode, "stdin");
    assert.equal(prep.outputMode, "jsonl");
    assert.deepEqual(prep.envOverrides, { CUSTOM_TOKEN: "1" });
    assert.throws(
      () => prep.createCommand(null),
      /temporary patch overlay file/,
    );
    const cmd = prep.createCommand(patchFile);
    assert.equal(cmd[0], path.resolve(process.execPath));
    assert.equal(cmd[1], path.resolve(script));
    assert.deepEqual(cmd.slice(2), [
      "--profile",
      "headless",
      "--patch",
      patchFile,
      "--json",
      "--permission-mode",
      "workspace-write",
      "--approval-policy",
      "never",
      "--dsh-extra",
      "-",
    ]);
    assert.equal(
      cmd.some((arg) => /cmd\.exe$|sh$|\/bin\/sh/i.test(arg)),
      false,
    );

    // Electron-as-Node resolved env merges underneath harness.env.
    const layout = createInstallLayout(path.join(dir, "app"));
    const appConfig = makeDshConfig(layout.exe, { CUSTOM_TOKEN: "yes" });
    const appPrep = prepareExec(
      {
        prompt: "hello app dsh",
        harness: "dsh",
        sandbox: "read-only",
      },
      {},
      appConfig,
    );
    assert.deepEqual(appPrep.envOverrides, {
      ELECTRON_RUN_AS_NODE: "1",
      CUSTOM_TOKEN: "yes",
    });
    const appCmd = appPrep.createCommand(patchFile);
    assert.deepEqual(appCmd.slice(0, 3), [
      layout.exe,
      "--expose-internals",
      layout.cliJs,
    ]);
    const overrideConfig = makeDshConfig(layout.exe, {
      ELECTRON_RUN_AS_NODE: "0",
    });
    const overridePrep = prepareExec(
      { prompt: "override env", harness: "dsh" },
      {},
      overrideConfig,
    );
    assert.equal(
      overridePrep.envOverrides?.ELECTRON_RUN_AS_NODE,
      "0",
      "harness.env must override resolved Electron env",
    );

    const resumed = prepareResume(
      {
        prompt: "continue dsh",
        harness: "dsh",
        session_id: "dsh-session-9",
      },
      {},
      undefined,
      config,
    );
    assert.equal(resumed.backend, "dsh");
    assert.equal(resumed.resumeSessionId, "dsh-session-9");
    const resumeCmd = resumed.createCommand(patchFile);
    assert.deepEqual(resumeCmd.slice(0, 2), [
      path.resolve(process.execPath),
      path.resolve(script),
    ]);
    assert.deepEqual(resumeCmd.slice(2), [
      "--profile",
      "headless",
      "--patch",
      patchFile,
      "--json",
      "--permission-mode",
      "workspace-write",
      "--approval-policy",
      "never",
      "--session-id",
      "dsh-session-9",
      "--dsh-extra",
      "-",
    ]);
    assert.equal(
      resumeCmd.some(
        (arg) => arg === "--continue" || arg === "--last",
      ),
      false,
    );

    assert.throws(
      () =>
        prepareResume(
          { prompt: "continue without id", harness: "dsh" },
          {},
          undefined,
          config,
        ),
      /requires an explicit non-empty session_id/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveDshWorktreeAddDir resolves common git dir and prepareExec passes it for worktrees", (t) => {
  const gitCheck = spawnSync("git", ["--version"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (gitCheck.error || gitCheck.status !== 0) {
    t.skip("git is not available");
    return;
  }
  const dir = tmpDir("harnesses-dsh-worktree-");
  const repo = tmpDir("harnesses-dsh-repo-");
  try {
    const script = path.join(dir, "mock-dsh.mjs");
    fs.writeFileSync(script, "#!/usr/bin/env node\n", "utf8");
    const patchFile = path.join(dir, "patch.yml");
    // Non-git directory resolves to null.
    assert.equal(resolveDshWorktreeAddDir(dir), null);

    const runGit = (args: string[], cwd?: string) =>
      spawnSync("git", args, {
        cwd,
        encoding: "utf8",
        windowsHide: true,
      });
    assert.equal(runGit(["init"], repo).status, 0);
    assert.equal(runGit(["config", "user.email", "test@example.com"], repo).status, 0);
    assert.equal(runGit(["config", "user.name", "Test"], repo).status, 0);
    fs.writeFileSync(path.join(repo, "file.txt"), "hello\n", "utf8");
    assert.equal(runGit(["add", "file.txt"], repo).status, 0);
    assert.equal(runGit(["commit", "-m", "init"], repo).status, 0);
    const worktreeDir = path.join(dir, "worktree");
    assert.equal(
      runGit(["worktree", "add", "--detach", worktreeDir, "HEAD"], repo).status,
      0,
    );
    const commonDir = resolveDshWorktreeAddDir(worktreeDir);
    assert.ok(commonDir);
    assert.equal(
      fs.realpathSync(commonDir),
      fs.realpathSync(path.join(repo, ".git")),
    );

    const config = makeDshConfig(script);
    const prep = prepareExec(
      {
        prompt: "worktree dsh",
        harness: "dsh",
        sandbox: "workspace-write",
        worktree: true,
      },
      {},
      config,
    );
    assert.ok(prep.prepareWorkspace, "dsh worktree should be deferred");
    prep.cwd = worktreeDir;
    const cmd = prep.createCommand(patchFile);
    const addDirIndex = cmd.indexOf("--add-dir");
    assert.ok(addDirIndex >= 0, "expected --add-dir in dsh command");
    assert.equal(cmd[addDirIndex + 1], commonDir);
    assert.equal(cmd[cmd.length - 1], "-");

    const readonlyConfig = makeDshConfig(script);
    const readonlyPrep = prepareExec(
      {
        prompt: "readonly worktree",
        harness: "dsh",
        sandbox: "read-only",
        worktree: true,
      },
      {},
      readonlyConfig,
    );
    readonlyPrep.cwd = worktreeDir;
    const readonlyCmd = readonlyPrep.createCommand(patchFile);
    assert.equal(readonlyCmd.includes("--add-dir"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("probeHarness runs standalone .mjs overrides via Node and Electron env", async () => {
  const dir = tmpDir("harnesses-dsh-probe-");
  try {
    // Standalone JS override is spawned as `node <script>` on every platform.
    const standalone = path.join(dir, "standalone-dsh.mjs");
    fs.writeFileSync(
      standalone,
      'process.stdout.write("dsh 0.3.0 standalone\\n");\n',
      "utf8",
    );
    const standaloneHarness = makeDshConfig(standalone).harnesses.dsh!;
    const standaloneResult = await probeHarness(standaloneHarness, {});
    assert.equal(standaloneResult.installed, true);
    assert.equal(standaloneResult.resolvedPath, path.resolve(standalone));
    assert.equal(standaloneResult.error, null);
    assert.equal(standaloneResult.version, "dsh 0.3.0 standalone");

    if (process.platform === "win32") {
      // A direct executable override verifies the dsh probe path on Windows.
      const harness = makeDshConfig(process.execPath).harnesses.dsh!;
      const result = await probeHarness(harness, {});
      assert.equal(result.installed, true);
      assert.equal(result.resolvedPath, path.resolve(process.execPath));
      assert.equal(result.error, null);
      assert.match(String(result.version), /^v?\d+\./);
      return;
    }

    const layout = createInstallLayout(path.join(dir, "app"));
    fs.writeFileSync(
      layout.exe,
      '#!/bin/sh\necho "dsh 0.3.0 electron=$ELECTRON_RUN_AS_NODE custom=$DSH_CUSTOM"\n',
      "utf8",
    );
    fs.chmodSync(layout.exe, 0o755);
    const harness = makeDshConfig(layout.exe, { DSH_CUSTOM: "yes" }).harnesses
      .dsh!;
    const result = await probeHarness(harness, {});
    assert.equal(result.installed, true);
    assert.equal(result.error, null);
    assert.equal(
      result.version,
      "dsh 0.3.0 electron=1 custom=yes",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runPreparedJob writes dsh overlay patch with private mode and always cleans temp dir", async () => {
  const dir = tmpDir("harnesses-dsh-runner-");
  try {
    const dshHome = path.join(dir, "dsh-home");
    const desktopDir = path.join(dshHome, "profiles", "desktop");
    fs.mkdirSync(desktopDir, { recursive: true });
    fs.writeFileSync(
      path.join(desktopDir, "cordis.patch.yml"),
      [
        "- id: llm-pi-ai",
        "  config:",
        "    providers:",
        "      - id: magpie",
        '        baseUrl: "https://example.test"',
        "- id: unrelated",
        "  config:",
        "    skip: true",
      ].join("\n"),
      "utf8",
    );

    const capturePath = path.join(dir, "captured-patch.yml");
    const metaPath = path.join(dir, "captured-meta.json");
    let patchFile = "";
    const prompt = "runner dsh prompt";
    const prep: PreparedRun = {
      backend: "dsh",
      harness_id: "dsh",
      harness_name: "DeepSeek Harness",
      model: "magpie/group/deepseek-v4.1-flash-1214",
      reasoning_effort: "max",
      prompt,
      label: null,
      workdir: process.cwd(),
      worktree: null,
      cwd: process.cwd(),
      sandbox: "danger-full-access",
      resumeSessionId: null,
      promptMode: "stdin",
      outputMode: "jsonl",
      envOverrides: { DSH_HOME: dshHome },
      inheritLocalCredentials: true,
      inheritDesktopProviders: true,
      createCommand: (outFile) => {
        assert.ok(outFile, "runner must pass the temp patch file path");
        patchFile = outFile;
        const script = `
const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const patchPath = ${JSON.stringify(patchFile)};
  const content = fs.readFileSync(patchPath, "utf8");
  const mode = fs.statSync(patchPath).mode & 0o777;
  fs.writeFileSync(${JSON.stringify(capturePath)}, content, "utf8");
  fs.writeFileSync(
    ${JSON.stringify(metaPath)},
    JSON.stringify({ mode, input, patchPath }),
    "utf8",
  );
  process.stdout.write(JSON.stringify({
    type: "session",
    sessionId: "dsh-run-session",
    cwd: process.cwd(),
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "final",
    sessionId: "dsh-run-session",
    reason: { kind: "completed" },
    text: "dsh done",
  }) + "\\n");
});
`;
        return [process.execPath, "-e", script];
      },
    };

    const manager = new JobManager({ env: {}, maxWorkers: 1 });
    const job = manager.createJob({
      prompt,
      label: "dsh-runner",
      backend: "dsh",
      harness_id: "dsh",
      model: prep.model,
      reasoning_effort: "max",
      workdir: process.cwd(),
      worktree: null,
    });
    job.status = "running";
    const outcome = await runPreparedJob(job, prep, {});
    assert.equal(outcome.isError, false, outcome.error ?? "");
    assert.equal(outcome.finalOutput, "dsh done");
    assert.equal(job.session_id, "dsh-run-session");
    assert.ok(patchFile);
    assert.equal(path.basename(path.dirname(patchFile)).startsWith("harnesses-dsh-"), true);
    assert.equal(fs.existsSync(patchFile), false, "patch file must be cleaned up");
    assert.equal(
      fs.existsSync(path.dirname(patchFile)),
      false,
      "per-job temp dir must be cleaned up",
    );

    const captured = fs.readFileSync(capturePath, "utf8");
    assert.ok(captured.includes("- id: credentials\n  disabled: false"));
    assert.ok(captured.includes("- id: llm-pi-ai"));
    assert.ok(captured.includes('baseUrl: "https://example.test"'));
    assert.ok(!captured.includes("unrelated"));
    assert.ok(
      captured.includes(
        [
          "- id: agent-default-model",
          "  config:",
          '    provider: "magpie"',
          '    model: "group/deepseek-v4.1-flash-1214"',
          '    reasoningEffort: "max"',
        ].join("\n"),
      ),
    );
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
      mode: number;
      input: string;
    };
    assert.equal(meta.input, prompt);
    if (process.platform !== "win32") {
      assert.equal(meta.mode, 0o600);
    }

    // Failing dsh processes also clean up the temp overlay directory.
    let failedPatch = "";
    const failedPrep: PreparedRun = {
      ...prep,
      envOverrides: { DSH_HOME: dshHome },
      createCommand: (outFile) => {
        assert.ok(outFile);
        failedPatch = outFile;
        return [
          process.execPath,
          "-e",
          `const fs=require("node:fs");fs.readFileSync(${JSON.stringify(outFile)},"utf8");process.stderr.write("mock failure\\n");process.exit(3);`,
        ];
      },
    };
    const failJob = manager.createJob({
      prompt: "fail dsh",
      label: "dsh-fail",
      backend: "dsh",
      harness_id: "dsh",
      model: prep.model,
      reasoning_effort: "max",
      workdir: process.cwd(),
      worktree: null,
    });
    failJob.status = "running";
    const failOutcome = await runPreparedJob(failJob, failedPrep, {});
    assert.equal(failOutcome.isError, true);
    assert.match(failOutcome.error ?? "", /mock failure/);
    assert.ok(failedPatch);
    assert.equal(fs.existsSync(path.dirname(failedPatch)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("shutdownAndWait settles active dsh runners and cleans temp overlay dirs", async () => {
  const dir = tmpDir("harnesses-dsh-shutdown-");
  const capturePath = path.join(dir, "capture.json");
  const pidPath = path.join(dir, "grandchild.pid");
  let grandchildPid = 0;
  let patchFile = "";
  const prep: PreparedRun = {
    backend: "dsh",
    harness_id: "dsh",
    model: "deepseek-official/deepseek-flash",
    reasoning_effort: null,
    prompt: "shutdown dsh",
    label: null,
    workdir: process.cwd(),
    worktree: null,
    cwd: process.cwd(),
    sandbox: "danger-full-access",
    resumeSessionId: null,
    promptMode: "stdin",
    outputMode: "jsonl",
    createCommand: (outFile) => {
      assert.ok(outFile);
      patchFile = outFile;
      const script = `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const patchPath = ${JSON.stringify(patchFile)};
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ patchPath }));
const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], {
  stdio: ["ignore", 1, 2],
  detached: true,
  windowsHide: true,
});
if (g.pid) fs.writeFileSync(${JSON.stringify(pidPath)}, String(g.pid));
g.unref();
setInterval(() => {}, 1000);
`;
      return [process.execPath, "-e", script];
    },
  };

  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  try {
    const job = manager.createJob({
      prompt: prep.prompt,
      label: "shutdown-dsh",
      backend: "dsh",
      harness_id: "dsh",
      model: prep.model,
      reasoning_effort: null,
      workdir: process.cwd(),
      worktree: null,
    });
    const runPromise = manager.startJob(job, prep);
    await waitForFile(capturePath);
    assert.ok(patchFile);
    assert.equal(fs.existsSync(path.dirname(patchFile)), true);
    try {
      grandchildPid = Number(fs.readFileSync(pidPath, "utf8"));
    } catch {
      grandchildPid = 0;
    }

    await manager.shutdownAndWait(2500);
    assert.equal(job.status, "cancelled");
    assert.equal(
      fs.existsSync(path.dirname(patchFile)),
      false,
      "shutdownAndWait must await runner temp overlay cleanup",
    );
    await Promise.race([runPromise, delay(500)]);
  } finally {
    if (Number.isInteger(grandchildPid) && grandchildPid > 0) {
      try {
        process.kill(grandchildPid);
      } catch {
        // already terminated
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
