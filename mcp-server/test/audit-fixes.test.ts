import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareExec, prepareResume } from "../src/exec.ts";
import {
  ConfigStore,
  defaultUserConfig,
  loadUserConfig,
  validateUserConfig,
} from "../src/user-config.ts";
import { OrchestratorServer } from "../src/server.ts";
import { discoverModels } from "../src/model-discovery.ts";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function isolatedHomeEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "PI_CODING_AGENT_DIR",
    "PI_CLI_JS",
    "PI_NODE_EXE",
    "HARNESSES_CONFIG_PATH",
    "npm_config_prefix",
    "NPM_CONFIG_PREFIX",
  ]) {
    delete env[key];
  }
  const emptyBin = path.join(home, "empty-bin");
  fs.mkdirSync(emptyBin, { recursive: true });
  env.HOME = home;
  env.USERPROFILE = home;
  env.APPDATA = path.join(home, "appdata");
  env.LOCALAPPDATA = path.join(home, "localappdata");
  env.PATH = emptyBin;
  env.Path = emptyBin;
  env.path = emptyBin;
  env.HARNESSES_DATA_DIR = path.join(home, "data");
  return env;
}

test("Goose ACP uses GOOSE_MODE=approve for non-full-access sandboxes and auto for danger-full-access", () => {
  const dir = tmpDir("harnesses-goose-acp-mode-");
  try {
    // Static JS text containing `acp` marks Goose as ACP-capable without spawning.
    const scriptPath = path.join(dir, "goose-acp.mjs");
    fs.writeFileSync(scriptPath, "// acp\n", "utf8");

    for (const sandbox of [
      "read-only",
      "workspace-write",
      "danger-full-access",
    ] as const) {
      const expectedMode = sandbox === "danger-full-access" ? "auto" : "approve";
      const config = defaultUserConfig({});
      const goose = config.harnesses.goose!;
      goose.enabled = true;
      goose.command = scriptPath;

      const execPrep = prepareExec(
        { prompt: "hello goose", harness: "goose", sandbox, workdir: dir },
        {},
        config,
      );
      assert.equal(execPrep.bidirectional?.protocol, "acp");
      assert.equal(execPrep.envOverrides?.GOOSE_MODE, expectedMode);

      const resumePrep = prepareResume(
        {
          prompt: "resume goose",
          harness: "goose",
          session_id: "sess-goose-acp",
          sandbox,
          workdir: dir,
        },
        {},
        undefined,
        config,
      );
      assert.equal(resumePrep.bidirectional?.protocol, "acp");
      assert.equal(resumePrep.envOverrides?.GOOSE_MODE, expectedMode);
    }

    // harness.env must NOT be able to escalate a sandboxed ACP run to auto-approve.
    for (const sandbox of ["read-only", "workspace-write"] as const) {
      const config = defaultUserConfig({});
      const goose = config.harnesses.goose!;
      goose.enabled = true;
      goose.command = scriptPath;
      goose.env = { GOOSE_MODE: "auto", CUSTOM_FLAG: "kept" };

      const execPrep = prepareExec(
        { prompt: "hello goose", harness: "goose", sandbox, workdir: dir },
        {},
        config,
      );
      assert.equal(execPrep.bidirectional?.protocol, "acp");
      assert.equal(execPrep.envOverrides?.GOOSE_MODE, "approve");
      assert.equal(execPrep.envOverrides?.CUSTOM_FLAG, "kept");

      const resumePrep = prepareResume(
        {
          prompt: "resume goose",
          harness: "goose",
          session_id: "sess-goose-acp",
          sandbox,
          workdir: dir,
        },
        {},
        undefined,
        config,
      );
      assert.equal(resumePrep.bidirectional?.protocol, "acp");
      assert.equal(resumePrep.envOverrides?.GOOSE_MODE, "approve");
      assert.equal(resumePrep.envOverrides?.CUSTOM_FLAG, "kept");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("single active model key is not an authoritative catalog across 7 local-config discoverers", async () => {
  const cases: Array<{
    id: string;
    filePath: (home: string) => string;
    singleContent: string;
    listContent: string;
    expectedSingle: string;
    expectedList: string[];
  }> = [
    {
      id: "copilot",
      filePath: (home) => path.join(home, ".copilot", "config.json"),
      singleContent: JSON.stringify({ model: "gpt-5-active" }),
      listContent: JSON.stringify({ models: ["gpt-5-active", "gpt-5-mini"] }),
      expectedSingle: "gpt-5-active",
      expectedList: ["gpt-5-active", "gpt-5-mini"],
    },
    {
      id: "cursor",
      filePath: (home) => path.join(home, ".cursor", "cli-config.json"),
      singleContent: JSON.stringify({ model: "cursor-active" }),
      listContent: JSON.stringify({ availableModels: ["cursor-a", "cursor-b"] }),
      expectedSingle: "cursor-active",
      expectedList: ["cursor-a", "cursor-b"],
    },
    {
      id: "qwen",
      filePath: (home) => path.join(home, ".qwen", "settings.json"),
      singleContent: JSON.stringify({ model: "qwen3-coder-plus" }),
      listContent: JSON.stringify({ models: ["qwen3-coder-plus", "qwen3-max"] }),
      expectedSingle: "qwen3-coder-plus",
      expectedList: ["qwen3-coder-plus", "qwen3-max"],
    },
    {
      id: "kimi",
      filePath: (home) => path.join(home, ".kimi", "config.toml"),
      singleContent: 'model = "kimi-k2-turbo"\n',
      listContent: JSON.stringify({ customModels: ["kimi-k2-turbo", "kimi-latest"] }),
      expectedSingle: "kimi-k2-turbo",
      expectedList: ["kimi-k2-turbo", "kimi-latest"],
    },
    {
      id: "droid",
      filePath: (home) => path.join(home, ".factory", "config.json"),
      singleContent: JSON.stringify({ model: "claude-sonnet-4-5" }),
      listContent: JSON.stringify({ models: ["claude-sonnet-4-5", "gpt-5"] }),
      expectedSingle: "claude-sonnet-4-5",
      expectedList: ["claude-sonnet-4-5", "gpt-5"],
    },
    {
      id: "amp",
      filePath: (home) => path.join(home, ".amp", "config.json"),
      singleContent: JSON.stringify({ "amp.model": "smart" }),
      listContent: JSON.stringify({ models: ["smart", "rush", "deep"] }),
      expectedSingle: "smart",
      expectedList: ["smart", "rush", "deep"],
    },
    {
      id: "goose",
      filePath: (home) =>
        path.join(home, ".config", "goose", "config.yaml"),
      singleContent: "GOOSE_MODEL: claude-sonnet-4-5\n",
      listContent: JSON.stringify({ models: ["goose-model-a", "goose-model-b"] }),
      expectedSingle: "claude-sonnet-4-5",
      expectedList: ["goose-model-a", "goose-model-b"],
    },
  ];

  for (const item of cases) {
    const home = tmpDir(`harnesses-disc-${item.id}-single-`);
    try {
      const env = isolatedHomeEnv(home);
      const config = defaultUserConfig(env);
      for (const key of Object.keys(config.harnesses)) {
        config.harnesses[key]!.enabled = false;
      }
      const harness = config.harnesses[item.id]!;
      harness.command = path.join(home, "missing-bin", item.id);

      const filePath = item.filePath(home);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });

      // 1) Lone scalar model/default/TOML/YAML key -> present, but not authoritative.
      fs.writeFileSync(filePath, item.singleContent, "utf8");
      const singleResult = await discoverModels(config, {
        harnessIds: [item.id],
        env,
      });
      assert.equal(
        singleResult.harnesses[0]?.authoritativeCatalog,
        false,
        `${item.id} single active model must not set authoritativeCatalog`,
      );
      assert.ok(
        singleResult.models.some((m) => m.model === item.expectedSingle),
        `${item.id} single model should still be listed: ${JSON.stringify(singleResult.models.map((m) => m.model))}`,
      );

      // 2) Explicit model array key -> authoritative catalog.
      const listFile =
        item.id === "kimi"
          ? path.join(home, ".kimi", "config.json")
          : item.id === "goose"
            ? path.join(home, ".config", "goose", "config.json")
            : filePath;
      if (listFile !== filePath) fs.rmSync(filePath);
      fs.mkdirSync(path.dirname(listFile), { recursive: true });
      fs.writeFileSync(listFile, item.listContent, "utf8");
      const listResult = await discoverModels(config, {
        harnessIds: [item.id],
        env,
      });
      assert.equal(
        listResult.harnesses[0]?.authoritativeCatalog,
        true,
        `${item.id} explicit models array must set authoritativeCatalog`,
      );
      const listSlugs = listResult.models.map((m) => m.model);
      for (const expected of item.expectedList) {
        assert.ok(
          listSlugs.includes(expected),
          `${item.id} list model ${expected} missing in ${JSON.stringify(listSlugs)}`,
        );
      }

      // 3) JSON model key plus empty/all-invalid array -> still not authoritative.
      if (listFile.endsWith(".json")) {
        fs.writeFileSync(
          listFile,
          JSON.stringify({ model: item.expectedSingle, models: ["", 42, {}] }),
          "utf8",
        );
        const invalidArrayResult = await discoverModels(config, {
          harnessIds: [item.id],
          env,
        });
        assert.equal(
          invalidArrayResult.harnesses[0]?.authoritativeCatalog,
          false,
          `${item.id} invalid model array entries must not set authoritativeCatalog`,
        );
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test("Pi enabledModels strips :effort suffixes and subset filtering is non-authoritative", async () => {
  const home = tmpDir("harnesses-pi-effort-scope-");
  try {
    const env = isolatedHomeEnv(home);
    const agentDir = path.join(home, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          magpie: {
            models: [
              { id: "flash-route", name: "Flash Route" },
              { id: "group/flash-route", name: "Group Flash Route" },
            ],
          },
          google: {
            models: [{ id: "gemini-pro", name: "Gemini Pro" }],
          },
        },
      }),
      "utf8",
    );

    const config = defaultUserConfig(env);
    for (const key of Object.keys(config.harnesses)) {
      config.harnesses[key]!.enabled = false;
    }
    const pi = config.harnesses.pi!;
    pi.enabled = true;
    pi.command = path.join(home, "missing-bin", "pi");

    const settingsPath = path.join(agentDir, "settings.json");
    const runWithEnabled = async (enabledModels?: string[]) => {
      fs.writeFileSync(
        settingsPath,
        JSON.stringify(enabledModels ? { enabledModels } : {}),
        "utf8",
      );
      return discoverModels(config, { harnessIds: ["pi"], env });
    };

    // Empty / omitted enabledModels: full catalog preserved and authoritative.
    const omitted = await runWithEnabled();
    assert.equal(omitted.harnesses[0]?.authoritativeCatalog, true);
    assert.deepEqual(omitted.models.map((m) => m.model).sort(), [
      "google/gemini-pro",
      "magpie/flash-route",
      "magpie/group/flash-route",
    ]);
    const emptyList = await runWithEnabled([]);
    assert.equal(emptyList.harnesses[0]?.authoritativeCatalog, true);
    assert.equal(emptyList.models.length, 3);

    // :high suffix on full provider/model slug matches the model.
    const singleSuffix = await runWithEnabled([
      "magpie/group/flash-route:high",
    ]);
    assert.deepEqual(singleSuffix.models.map((m) => m.model), [
      "magpie/group/flash-route",
    ]);
    // Subset filter dropped other models -> non-authoritative.
    assert.equal(singleSuffix.harnesses[0]?.authoritativeCatalog, false);

    // Bare model segment with :medium + glob with :xhigh both strip suffixes.
    const mixedSuffix = await runWithEnabled([
      "flash-route:medium",
      "google/*:xhigh",
    ]);
    assert.deepEqual(mixedSuffix.models.map((m) => m.model).sort(), [
      "google/gemini-pro",
      "magpie/flash-route",
    ]);
    assert.equal(mixedSuffix.harnesses[0]?.authoritativeCatalog, false);

    // enabledModels matches ALL discovered models -> nothing dropped -> authoritative.
    const allMatch = await runWithEnabled(["*:high"]);
    assert.equal(allMatch.models.length, 3);
    assert.equal(allMatch.harnesses[0]?.authoritativeCatalog, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Pi enabledModels preserves colon-tagged model IDs and strips later thinking suffixes", async () => {
  const home = tmpDir("harnesses-pi-colon-model-");
  try {
    const env = isolatedHomeEnv(home);
    const agentDir = path.join(home, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          ollama: {
            models: [
              { id: "qwen3:32b", name: "Qwen3 32B" },
              { id: "qwen3:8b", name: "Qwen3 8B" },
            ],
          },
        },
      }),
      "utf8",
    );

    const config = defaultUserConfig(env);
    for (const key of Object.keys(config.harnesses)) {
      config.harnesses[key]!.enabled = false;
    }
    const pi = config.harnesses.pi!;
    pi.enabled = true;
    pi.command = path.join(home, "missing-bin", "pi");

    const settingsPath = path.join(agentDir, "settings.json");
    const runWithEnabled = async (enabledModels: string[]) => {
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ enabledModels }),
        "utf8",
      );
      return discoverModels(config, { harnessIds: ["pi"], env });
    };

    // Exact colon-tagged model ID is preserved (not stripped to `ollama/qwen3`).
    const exactColon = await runWithEnabled(["ollama/qwen3:32b"]);
    assert.deepEqual(exactColon.models.map((m) => m.model), [
      "ollama/qwen3:32b",
    ]);
    assert.equal(exactColon.harnesses[0]?.authoritativeCatalog, false);

    // Later known thinking suffix strips to the colon-tagged model ID.
    const colonThinking = await runWithEnabled(["ollama/qwen3:32b:high"]);
    assert.deepEqual(colonThinking.models.map((m) => m.model), [
      "ollama/qwen3:32b",
    ]);
    assert.equal(colonThinking.harnesses[0]?.authoritativeCatalog, false);

    // Both colon-tagged models still match the full catalog when allowed.
    const allColon = await runWithEnabled([
      "ollama/qwen3:32b",
      "ollama/qwen3:8b:medium",
    ]);
    assert.deepEqual(allColon.models.map((m) => m.model).sort(), [
      "ollama/qwen3:32b",
      "ollama/qwen3:8b",
    ]);
    assert.equal(allColon.harnesses[0]?.authoritativeCatalog, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("uiLocale round-trips through ConfigStore and is exposed on app_get_job", async () => {
  const dir = tmpDir("harnesses-ui-locale-");
  const env = isolatedHomeEnv(dir);
  const configPath = path.join(dir, "config.json");
  try {
    const store = new ConfigStore({ env, configPath });
    for (const locale of ["zh-CN", "es-419", "fr"]) {
      const saved = store.save({ ...defaultUserConfig(env), uiLocale: locale });
      assert.equal(saved.uiLocale, locale);
      assert.equal(loadUserConfig(env, configPath).uiLocale, locale);
      assert.equal(
        new ConfigStore({ env, configPath }).getConfig().uiLocale,
        locale,
      );
      const persisted = JSON.parse(fs.readFileSync(configPath, "utf8"));
      assert.equal(persisted.uiLocale, locale);
    }

    for (const value of ["auto", "AUTO", "", "   ", null, undefined]) {
      const saved = store.save({ ...defaultUserConfig(env), uiLocale: value });
      assert.equal(saved.uiLocale, undefined);
      assert.equal(loadUserConfig(env, configPath).uiLocale, undefined);
      const persisted = JSON.parse(fs.readFileSync(configPath, "utf8"));
      assert.equal("uiLocale" in persisted, false);
    }

    for (const bad of ["../bad", "en US!", "toolongsegment", "zh_CN"]) {
      assert.throws(
        () => validateUserConfig({ ...defaultUserConfig(env), uiLocale: bad }),
        /Invalid user config at 'uiLocale'/,
      );
    }

    // Legacy configs with an invalid uiLocale drop the field instead of failing.
    fs.writeFileSync(
      configPath,
      JSON.stringify({ ...defaultUserConfig(env), uiLocale: "../bad" }),
      "utf8",
    );
    assert.equal(loadUserConfig(env, configPath).uiLocale, undefined);

    store.save({ ...defaultUserConfig(env), uiLocale: "zh-CN" });
    const server = new OrchestratorServer({
      env,
      configStore: new ConfigStore({ env, configPath }),
      disableHistory: true,
      disableLiveSignals: true,
    });
    try {
      const job = server.manager.createJob({
        prompt: "locale check",
        label: null,
        backend: "pi",
        harness_id: "pi",
        model: "pi-default",
        reasoning_effort: null,
        workdir: dir,
        worktree: null,
      });
      const response = await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "app_get_job", arguments: { job_id: job.job_id } },
      });
      assert.ok(response && !Array.isArray(response));
      const result = (response as Record<string, any>).result;
      assert.equal(result.structuredContent.ui_locale, "zh-CN");
      assert.equal(JSON.parse(result.content[0].text).ui_locale, "zh-CN");
    } finally {
      await server.shutdownAndWait(2500);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
