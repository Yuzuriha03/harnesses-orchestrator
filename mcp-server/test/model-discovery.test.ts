import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  defaultUserConfig,
  saveUserConfig,
  validateUserConfig,
  type HarnessConfig,
  type ModelProfile,
  type UserConfig,
} from "../src/user-config.ts";
import { VALID_REASONING_EFFORTS } from "../src/effort.ts";
import {
  discoverModels,
  parseCodexConfigToml,
  parseCodexModelCatalog,
  parseCopilotConfigJson,
  parseDshPatchYaml,
  parseOpenCodeModelsOutput,
  parsePiAuthProviderNames,
  parsePiListModelsOutput,
  parsePiModelsJson,
  parsePiSettingsJson,
  type DiscoveredModel,
  type ModelDiscoveryResult,
} from "../src/model-discovery.ts";
import { OrchestratorServer } from "../src/server.ts";
import { TOOL_DEFINITIONS } from "../src/tool-definitions.ts";
import type { JsonRpcResponse } from "../src/types.ts";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function isolatedEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "PI_CODING_AGENT_DIR",
    "PI_CLI_JS",
    "PI_NODE_EXE",
    "DSH_CLI_PATH",
    "DSH_HOME",
    "DSH_HEADLESS_INHERIT_DESKTOP_PROVIDERS",
    "CODEX_HOME",
    "CLAUDE_CONFIG_DIR",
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

function missingCommand(home: string, name: string): string {
  return path.join(home, "missing-bin", name);
}

/**
 * Create a fake CLI usable via resolveHarnessCommand/spawnProcess on every
 * platform without invoking cmd.exe. Returns the configured command path.
 */
function createFakeCli(dir: string, name: string, scriptBody: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const cliFile = path.join(dir, `${name}-cli.cjs`);
  fs.writeFileSync(cliFile, scriptBody, "utf8");
  if (process.platform === "win32") {
    const shim = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(
      shim,
      [
        "@ECHO off",
        "SET dp0=%~dp0",
        'if exist "%dp0%\\node.exe" ( set "_prog=%dp0%\\node.exe" ) else ( set "_prog=node" )',
        `"%_prog%" "%dp0%\\${path.basename(cliFile)}" %*`,
      ].join("\r\n") + "\r\n",
      "utf8",
    );
    return shim;
  }
  const launcher = path.join(dir, name);
  fs.writeFileSync(
    launcher,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cliFile)} "$@"\n`,
    "utf8",
  );
  fs.chmodSync(launcher, 0o755);
  return launcher;
}

function configWithHarnesses(
  env: NodeJS.ProcessEnv,
  harnesses: Record<string, HarnessConfig>,
): UserConfig {
  const config = defaultUserConfig(env);
  config.harnesses = harnesses;
  return config;
}

function assertValidEffortContract(model: DiscoveredModel): void {
  const valid = VALID_REASONING_EFFORTS as readonly string[];
  for (const effort of model.supportedEfforts) {
    assert.ok(valid.includes(effort), `invalid supported effort '${effort}'`);
  }
  assert.equal(
    new Set(model.supportedEfforts).size,
    model.supportedEfforts.length,
    "supportedEfforts must be unique",
  );
  if (model.defaultEffort !== null) {
    assert.ok(
      valid.includes(model.defaultEffort),
      `invalid default effort '${model.defaultEffort}'`,
    );
    if (model.supportedEfforts.length > 0) {
      assert.ok(
        model.supportedEfforts.includes(model.defaultEffort),
        `default effort '${model.defaultEffort}' must be in supportedEfforts`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Pi discovery
// ---------------------------------------------------------------------------

test("Pi discovery parses models.json (null thinkingLevelMap entries filtered) and merges pi --list-models", async () => {
  const home = tmpDir("harnesses-disc-pi-");
  try {
    const env = isolatedEnv(home);
    const agentDir = path.join(home, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const modelsJson = {
      providers: {
        magpie: {
          name: "Magpie",
          apiKey: "pi-secret-marker",
          models: [
            {
              id: "deepseek-flash",
              name: "DeepSeek Flash",
              reasoning: true,
              thinkingLevelMap: {
                off: null,
                minimal: null,
                low: "low",
                medium: null,
                high: "high",
                xhigh: null,
                max: "max",
              },
            },
            {
              id: "reasoner",
              name: "Reasoner",
              reasoning: true,
            },
          ],
        },
      },
    };
    fs.writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify(modelsJson, null, 2),
      "utf8",
    );

    const fakePi = createFakeCli(
      path.join(home, "bin"),
      "pi",
      `process.stdout.write(${JSON.stringify(
        [
          "provider  model  context  max-out  thinking  images",
          "magpie  deepseek-flash  128k  8k  yes  no",
          "magpie  list-only  128k  8k  yes  no",
          "acme  text-only  64k  4k  no  yes",
          "",
        ].join("\n"),
      )});\n`,
    );

    const config = configWithHarnesses(env, {
      pi: {
        id: "pi",
        type: "pi",
        displayName: "Pi CLI",
        enabled: true,
        command: fakePi,
      },
    });

    const result = await discoverModels(config, {
      harnessIds: ["pi"],
      env,
    });
    assert.equal(result.harnesses.length, 1);
    assert.equal(result.harnesses[0]?.error, null);
    assert.equal(result.harnesses[0]?.count, 4);
    assert.equal(result.harnesses[0]?.authoritativeCatalog, true);
    assert.deepEqual(result.harnesses[0]?.sources, [
      "~/.pi/agent/models.json",
      "pi --list-models",
    ]);
    // Env-var providers listed by pi --list-models are not blocked by models.json.
    assert.ok(result.models.some((model) => model.model === "acme/text-only"));

    const bySlug = new Map(result.models.map((model) => [model.model, model]));
    assert.equal(bySlug.size, 4);

    const flash = bySlug.get("magpie/deepseek-flash");
    assert.ok(flash);
    assert.equal(flash.label, "Pi · DeepSeek Flash");
    assert.deepEqual(flash.supportedEfforts, ["low", "high", "max"]);
    assert.equal(flash.defaultEffort, "high");
    assert.equal(flash.source, "~/.pi/agent/models.json");
    assert.equal(flash.alreadyConfigured, false);

    const reasoner = bySlug.get("magpie/reasoner");
    assert.ok(reasoner);
    assert.equal(reasoner.label, "Pi · Reasoner");
    assert.deepEqual(reasoner.supportedEfforts, ["low", "medium", "high"]);
    assert.equal(reasoner.source, "~/.pi/agent/models.json");

    const listOnly = bySlug.get("magpie/list-only");
    assert.ok(listOnly);
    assert.equal(listOnly.label, "Pi · list-only");
    assert.deepEqual(listOnly.supportedEfforts, ["low", "medium", "high"]);
    assert.equal(listOnly.source, "pi --list-models");

    const textOnly = bySlug.get("acme/text-only");
    assert.ok(textOnly);
    assert.deepEqual(textOnly.supportedEfforts, []);
    assert.equal(textOnly.defaultEffort, null);
    assert.equal(textOnly.source, "pi --list-models");

    // models.json entry was not duplicated or overwritten by --list-models.
    assert.equal(
      result.models.filter((model) => model.model === "magpie/deepseek-flash").length,
      1,
    );
    assert.ok(!JSON.stringify(result).includes("pi-secret-marker"));

    // Pure parser helper checks.
    const parsed = parsePiModelsJson(JSON.stringify(modelsJson), {
      source: "fixture",
    });
    assert.equal(parsed.length, 2);
    const listed = parsePiListModelsOutput(
      "provider  model  context  max-out  thinking  images\nmagpie  x  1k  1k  yes  no\n",
      { source: "fixture-list" },
    );
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0]?.supportedEfforts, ["low", "medium", "high"]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Pi discovery keeps env-var list providers, reads auth provider names safely, and applies settings.enabledModels", async () => {
  const home = tmpDir("harnesses-disc-pi-settings-");
  try {
    const env = isolatedEnv(home);
    const agentDir = path.join(home, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const modelsSecret = "pi-models-secret-marker";
    const authSecret = "pi-auth-secret-marker";
    fs.writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          magpie: {
            apiKey: modelsSecret,
            models: [
              { id: "deepseek-flash", name: "DeepSeek Flash", reasoning: true },
            ],
          },
        },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(agentDir, "auth.json"),
      JSON.stringify(
        {
          magpie: { token: authSecret },
          acme: { apiKey: "acme-auth-secret-marker" },
          emptyProvider: "",
          nullProvider: null,
        },
        null,
        2,
      ),
      "utf8",
    );
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify(
        {
          defaultProvider: "magpie",
          defaultModel: "magpie/deepseek-flash",
          // Case-insensitive glob on full slug + exact match on model part.
          enabledModels: ["MAGPIE/*", "text-only"],
        },
        null,
        2,
      ),
      "utf8",
    );

    const fakePi = createFakeCli(
      path.join(home, "bin"),
      "pi",
      `process.stdout.write(${JSON.stringify(
        [
          "provider  model  context  max-out  thinking  images",
          "magpie  deepseek-flash  128k  8k  yes  no",
          "magpie  list-only  128k  8k  yes  no",
          "acme  text-only  64k  4k  no  yes",
          "google  gemini-2.5-pro  1m  64k  yes  yes",
          "",
        ].join("\n"),
      )});\n`,
    );

    const config = configWithHarnesses(env, {
      pi: {
        id: "pi",
        type: "pi",
        displayName: "Pi CLI",
        enabled: true,
        command: fakePi,
      },
    });

    const result = await discoverModels(config, {
      harnessIds: ["pi"],
      env,
    });
    assert.equal(result.harnesses[0]?.error, null);
    // enabledModels filtered out google/gemini-2.5-pro: subset is not authoritative.
    assert.equal(result.harnesses[0]?.authoritativeCatalog, false);
    assert.deepEqual(result.harnesses[0]?.sources, [
      "~/.pi/agent/models.json",
      "pi --list-models",
    ]);
    const slugs = result.models.map((model) => model.model).sort();
    assert.deepEqual(slugs, [
      "acme/text-only",
      "magpie/deepseek-flash",
      "magpie/list-only",
    ]);
    // Provider from auth.json is not blocked just because models.json exists.
    assert.ok(slugs.includes("acme/text-only"));
    // enabledModels filters out non-matching providers (google/*).
    assert.ok(!slugs.includes("google/gemini-2.5-pro"));

    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes(modelsSecret));
    assert.ok(!serialized.includes(authSecret));
    assert.ok(!serialized.includes("acme-auth-secret-marker"));

    // Pure parser helpers for auth provider names and settings metadata.
    assert.deepEqual(
      parsePiAuthProviderNames(
        JSON.stringify({
          magpie: { token: authSecret },
          acme: { apiKey: "k" },
          empty: "",
          nulled: null,
        }),
      ).sort(),
      ["acme", "magpie"],
    );
    assert.deepEqual(
      parsePiSettingsJson(
        JSON.stringify({
          defaultProvider: "magpie",
          defaultModel: "magpie/deepseek-flash",
          enabledModels: ["magpie/*", "  ", 42],
          apiKey: "ignored-secret",
        }),
      ),
      {
        defaultProvider: "magpie",
        defaultModel: "magpie/deepseek-flash",
        enabledModels: ["magpie/*"],
      },
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Pi discovery falls back to all pi --list-models candidates when no Pi config files exist", async () => {
  const home = tmpDir("harnesses-disc-pi-env-only-");
  try {
    const env = isolatedEnv(home);
    const fakePi = createFakeCli(
      path.join(home, "bin"),
      "pi",
      `process.stdout.write(${JSON.stringify(
        [
          "provider  model  context  max-out  thinking  images",
          "google  gemini-2.5-pro  1m  64k  yes  yes",
          "openai  gpt-5  200k  32k  yes  yes",
          "",
        ].join("\n"),
      )});\n`,
    );
    const config = configWithHarnesses(env, {
      pi: {
        id: "pi",
        type: "pi",
        displayName: "Pi CLI",
        enabled: true,
        command: fakePi,
      },
    });
    const result = await discoverModels(config, { harnessIds: ["pi"], env });
    assert.equal(result.harnesses[0]?.error, null);
    assert.equal(result.harnesses[0]?.authoritativeCatalog, true);
    assert.deepEqual(result.harnesses[0]?.sources, ["pi --list-models"]);
    assert.deepEqual(
      result.models.map((model) => model.model).sort(),
      ["google/gemini-2.5-pro", "openai/gpt-5"],
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Codex discovery
// ---------------------------------------------------------------------------

test("Codex discovery parses config.toml, catalog JSON, hidden entries, active model, and never leaks secrets", async () => {
  const home = tmpDir("harnesses-disc-codex-");
  try {
    const env = isolatedEnv(home);
    const codexHome = path.join(home, ".codex");
    fs.mkdirSync(codexHome, { recursive: true });
    const secretMarker = "sk-codex-secret-marker";
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      [
        'model = "gpt-6.3-astra"',
        'model_reasoning_effort = "high"',
        'model_catalog_json = "~/.codex/combined-model-catalog.json"',
        "",
        "[model_providers.magpie]",
        `api_key = "${secretMarker}"`,
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(codexHome, "combined-model-catalog.json"),
      JSON.stringify(
        {
          models: [
            {
              slug: "gpt-6.3-astra",
              display_name: "GPT-6.3-Astra",
              visibility: "list",
              default_reasoning_level: "medium",
              supported_reasoning_levels: [
                { effort: "low", description: "fast" },
                { effort: "medium", description: "balanced" },
                { effort: "high", description: "deep" },
                { effort: "minimal", description: "unsupported" },
                { effort: "max", description: "max" },
              ],
            },
            {
              slug: "hidden-hide",
              display_name: "Hidden Hide",
              visibility: "hide",
              supported_reasoning_levels: [{ effort: "high" }],
            },
            {
              slug: "hidden-upper",
              display_name: "Hidden Upper",
              visibility: "hidden",
              supported_reasoning_levels: [{ effort: "high" }],
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    fs.writeFileSync(
      path.join(codexHome, "models_cache.json"),
      JSON.stringify(
        {
          models: [
            {
              id: "cache-model",
              name: "Cache Model",
              default_effort: "high",
              supported_reasoning_levels: ["low", "high", "bogus"],
            },
            {
              slug: "gpt-6.3-astra",
              display_name: "GPT-6.3-Astra",
              default_reasoning_level: "low",
              supported_reasoning_levels: ["xhigh"],
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const config = configWithHarnesses(env, {
      codex: {
        id: "codex",
        type: "codex",
        displayName: "Codex CLI",
        enabled: true,
      },
    });
    const result = await discoverModels(config, {
      harnessIds: ["codex"],
      env,
    });
    assert.equal(result.harnesses[0]?.error, null);
    assert.equal(result.harnesses[0]?.count, 1);
    assert.equal(result.harnesses[0]?.authoritativeCatalog, true);
    assert.ok(
      result.harnesses[0]?.sources.includes("~/.codex/config.toml"),
    );
    assert.ok(
      result.harnesses[0]?.sources.includes(
        "~/.codex/combined-model-catalog.json",
      ),
    );
    // Explicit model_catalog_json wins exclusively: stale cache/models ignored.
    assert.ok(
      !result.harnesses[0]?.sources.includes("~/.codex/models_cache.json"),
    );

    const bySlug = new Map(result.models.map((model) => [model.model, model]));
    assert.ok(!bySlug.has("hidden-hide"));
    assert.ok(!bySlug.has("hidden-upper"));
    assert.ok(!bySlug.has("cache-model"));
    assert.equal(
      result.models.filter((model) => model.model === "gpt-6.3-astra").length,
      1,
    );

    const astra = bySlug.get("gpt-6.3-astra");
    assert.ok(astra);
    assert.equal(astra.label, "Codex · GPT-6.3-Astra");
    assert.deepEqual(astra.supportedEfforts, [
      "low",
      "medium",
      "high",
      "max",
    ]);
    assert.equal(astra.defaultEffort, "medium");
    assert.equal(astra.source, "~/.codex/combined-model-catalog.json");
    assert.equal(astra.alreadyConfigured, false);
    assert.ok(!JSON.stringify(result).includes(secretMarker));

    // Active config model is included when no catalog lists it.
    const codexHome2 = path.join(home, "codex-alt");
    fs.mkdirSync(codexHome2, { recursive: true });
    fs.writeFileSync(
      path.join(codexHome2, "config.toml"),
      ['model = "active-only"', 'model_reasoning_effort = "max"', ""].join("\n"),
      "utf8",
    );
    const env2 = { ...env, CODEX_HOME: codexHome2 };
    const result2 = await discoverModels(config, {
      harnessIds: ["codex"],
      env: env2,
    });
    assert.equal(result2.models.length, 1);
    const active = result2.models[0];
    assert.ok(active);
    assert.equal(active.model, "active-only");
    assert.equal(active.label, "Codex · active-only");
    assert.equal(active.defaultEffort, "max");
    assert.equal(active.source, "~/codex-alt/config.toml");
    assert.equal(result2.harnesses[0]?.authoritativeCatalog, false);

    // Without model_catalog_json, discovery falls back to models_cache.json and models.json.
    const codexHome3 = path.join(home, "codex-fallback");
    fs.mkdirSync(codexHome3, { recursive: true });
    fs.writeFileSync(
      path.join(codexHome3, "config.toml"),
      ['model = "active-fallback"', ""].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(codexHome3, "models_cache.json"),
      JSON.stringify(
        {
          models: [
            {
              slug: "cached-fallback",
              display_name: "Cached Fallback",
              supported_reasoning_levels: ["low", "high"],
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    fs.writeFileSync(
      path.join(codexHome3, "models.json"),
      JSON.stringify(
        {
          models: [
            {
              slug: "json-fallback",
              display_name: "JSON Fallback",
              supported_reasoning_levels: ["medium", "high"],
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    const result3 = await discoverModels(config, {
      harnessIds: ["codex"],
      env: { ...env, CODEX_HOME: codexHome3 },
    });
    const bySlug3 = new Map(result3.models.map((model) => [model.model, model]));
    assert.ok(bySlug3.has("active-fallback"));
    assert.ok(bySlug3.has("cached-fallback"));
    assert.ok(bySlug3.has("json-fallback"));
    assert.equal(bySlug3.get("cached-fallback")?.source, "~/codex-fallback/models_cache.json");
    assert.equal(bySlug3.get("json-fallback")?.source, "~/codex-fallback/models.json");
    assert.equal(result3.harnesses[0]?.authoritativeCatalog, true);

    // Pure parser helper checks.
    assert.deepEqual(
      parseCodexConfigToml(
        [
          'model = "m1"',
          'model_reasoning_effort = "high"',
          'model_catalog_json = "~/cat.json"',
          '[model_providers.x]',
          'model = "nested-ignored"',
        ].join("\n"),
      ),
      {
        model: "m1",
        modelReasoningEffort: "high",
        modelCatalogJson: "~/cat.json",
      },
    );
    assert.equal(
      parseCodexModelCatalog(
        JSON.stringify([{ id: "a", supported_reasoning_levels: ["low", "nope"] }]),
        { source: "fixture" },
      )[0]?.model,
      "a",
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// DeepSeek Harness (dsh) discovery
// ---------------------------------------------------------------------------

test("DSH discovery parses llm-pi-ai providers/models, filters invalid efforts, handles agent-default-model, and ignores credentials", async () => {
  const home = tmpDir("harnesses-disc-dsh-");
  try {
    const env = isolatedEnv(home);
    const dshHome = path.join(home, ".dsh");
    const desktopDir = path.join(dshHome, "profiles", "desktop");
    const headlessDir = path.join(dshHome, "profiles", "headless");
    fs.mkdirSync(desktopDir, { recursive: true });
    fs.mkdirSync(headlessDir, { recursive: true });

    const credentialMarker = "sk-dsh-credential-marker";
    const jsSecretMarker = "DSH_JS_SECRET_TOKEN";
    fs.writeFileSync(
      path.join(dshHome, ".credentials.yaml"),
      `secret: ${credentialMarker}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(desktopDir, "cordis.patch.yml"),
      [
        "- id: llm-pi-ai",
        '  name: "@deepseek-ai/dsh-llm-pi-ai"',
        "  config:",
        "    providers:",
        "      magpie:",
        "        displayName: Magpie",
        "        baseURL: https://example.invalid/v1",
        `        apiKey: !!js/process.env.${jsSecretMarker}`,
        "        models:",
        '          - id: "group/deepseek-v4.1-flash-1214"',
        '            name: "DeepSeek Flash"',
        "            reasoningEfforts:",
        "              minimal: minimal",
        "              low: low",
        "              medium: medium",
        "              high: high",
        "              xhigh: xhigh",
        "              max: max",
        '          - id: "group/astra"',
        '            name: "Astra"',
        "            reasoningEfforts:",
        "              low: low",
        "              high: high",
        "              max: max",
        "- id: agent-default-model",
        '  name: "@deepseek-ai/dsh-agent-default-model"',
        "  config:",
        "    provider: magpie",
        "    model: group/deepseek-v4.1-flash-1214",
        "    reasoningEffort: max",
        "- id: llm-deepseek",
        "  config:",
        "    models: []",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(headlessDir, "cordis.patch.yml"),
      [
        "- id: agent-default-model",
        "  config:",
        "    provider: vendor",
        "    model: unique-model",
        "    reasoningEffort: high",
        "",
      ].join("\n"),
      "utf8",
    );

    const config = configWithHarnesses(env, {
      dsh: {
        id: "dsh",
        type: "dsh",
        displayName: "DeepSeek Harness",
        enabled: true,
      },
    });
    // Default: headless profile only; desktop-only models must NOT be returned.
    const headlessOnly = await discoverModels(config, {
      harnessIds: ["dsh"],
      env,
    });
    assert.deepEqual(
      headlessOnly.models.map((model) => model.model),
      ["vendor/unique-model"],
    );
    assert.deepEqual(headlessOnly.harnesses[0]?.sources, [
      "~/.dsh/profiles/headless/cordis.patch.yml",
    ]);

    // Opt-in via harness.inheritDesktopProviders: true merges desktop + headless.
    config.harnesses.dsh!.inheritDesktopProviders = true;
    const result = await discoverModels(config, {
      harnessIds: ["dsh"],
      env,
    });
    assert.equal(result.harnesses[0]?.error, null);
    assert.equal(result.harnesses[0]?.count, 3);
    assert.deepEqual(result.harnesses[0]?.sources, [
      "~/.dsh/profiles/desktop/cordis.patch.yml",
      "~/.dsh/profiles/headless/cordis.patch.yml",
    ]);

    const bySlug = new Map(result.models.map((model) => [model.model, model]));
    assert.equal(bySlug.size, 3);

    const flash = bySlug.get("magpie/group/deepseek-v4.1-flash-1214");
    assert.ok(flash);
    assert.equal(flash.label, "DSH · DeepSeek Flash");
    // 'minimal' is not in VALID_REASONING_EFFORTS and must be omitted.
    assert.deepEqual(flash.supportedEfforts, [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    assert.equal(flash.defaultEffort, "max");
    assert.equal(
      flash.source,
      "~/.dsh/profiles/desktop/cordis.patch.yml",
    );
    assert.equal(flash.alreadyConfigured, false);

    const astra = bySlug.get("magpie/group/astra");
    assert.ok(astra);
    assert.equal(astra.label, "DSH · Astra");
    assert.deepEqual(astra.supportedEfforts, ["low", "high", "max"]);
    assert.equal(astra.defaultEffort, "high");

    const vendor = bySlug.get("vendor/unique-model");
    assert.ok(vendor);
    assert.equal(vendor.label, "DSH · unique-model");
    assert.equal(vendor.defaultEffort, "high");
    assert.equal(
      vendor.source,
      "~/.dsh/profiles/headless/cordis.patch.yml",
    );

    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes(credentialMarker));
    assert.ok(!serialized.includes(jsSecretMarker));
    assert.ok(!serialized.includes("credentials.yaml"));

    const parsedDirect = parseDshPatchYaml(
      [
        "- id: llm-pi-ai",
        "  config:",
        "    providers:",
        "      p1:",
        "        models:",
        "          - id: x/y",
        "            name: XY",
        "            reasoningEfforts:",
        "              low: low",
        "              minimal: minimal",
      ].join("\n"),
      { source: "fixture.yml" },
    );
    assert.equal(parsedDirect.length, 1);
    assert.equal(parsedDirect[0]?.model, "p1/x/y");
    assert.deepEqual(parsedDirect[0]?.supportedEfforts, ["low"]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("DSH discovery falls back to deepseek-official/deepseek-chat when patch files have no models", async () => {
  const home = tmpDir("harnesses-disc-dsh-fallback-");
  try {
    const env = isolatedEnv(home);
    const dshHome = path.join(home, "empty-dsh");
    fs.mkdirSync(dshHome, { recursive: true });
    const config = configWithHarnesses(env, {
      dsh: {
        id: "dsh",
        type: "dsh",
        displayName: "DeepSeek Harness",
        enabled: false,
      },
    });
    const result = await discoverModels(config, {
      harnessIds: ["dsh"],
      env: { ...env, DSH_HOME: dshHome },
    });
    assert.equal(result.models.length, 1);
    const fallback = result.models[0];
    assert.ok(fallback);
    assert.equal(fallback.model, "deepseek-official/deepseek-chat");
    assert.equal(fallback.label, "DSH · DeepSeek Chat");
    assert.equal(fallback.source, "dsh default");
    assert.deepEqual(fallback.supportedEfforts, ["low", "high", "max"]);
    assert.equal(fallback.defaultEffort, "high");
    assert.equal(fallback.alreadyConfigured, true);
    assert.equal(result.harnesses[0]?.count, 1);
    assert.equal(result.harnesses[0]?.enabled, false);
    assert.deepEqual(result.harnesses[0]?.sources, ["dsh default"]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Claude discovery
// ---------------------------------------------------------------------------

test("Claude discovery returns only configured models, falls back to aliases when unconfigured, and never leaks API keys", async () => {
  const home = tmpDir("harnesses-disc-claude-");
  try {
    const env = isolatedEnv(home);
    const claudeDir = path.join(home, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    const apiKeyMarker = "sk-ant-secret-marker";
    const otherEnvMarker = "other-claude-secret-marker";
    const settingsPath = path.join(claudeDir, "settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          model: "opus",
          availableModels: ["claude-sonnet-4-5", "opus"],
          env: {
            ANTHROPIC_API_KEY: apiKeyMarker,
            ANTHROPIC_AUTH_TOKEN: otherEnvMarker,
            ANTHROPIC_MODEL: "claude-opus-4-1",
            ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-4-5",
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const config = configWithHarnesses(env, {
      claude: {
        id: "claude",
        type: "claude",
        displayName: "Claude Code",
        enabled: false,
        command: missingCommand(home, "claude"),
      },
    });
    const result = await discoverModels(config, {
      harnessIds: ["claude"],
      env,
    });
    assert.equal(result.harnesses[0]?.error, null);
    assert.equal(result.harnesses[0]?.authoritativeCatalog, true);
    assert.deepEqual(result.harnesses[0]?.sources, ["~/.claude/settings.json"]);
    const bySlug = new Map(result.models.map((model) => [model.model, model]));
    assert.deepEqual(
      result.models.map((model) => model.model).sort(),
      [
        "claude-haiku-4-5",
        "claude-opus-4-1",
        "claude-sonnet-4-5",
        "opus",
      ],
    );
    // Configured models must not get unconfigured hardcoded aliases appended.
    assert.ok(!bySlug.has("sonnet"));
    assert.ok(!bySlug.has("haiku"));
    assert.equal(
      result.models.filter((model) => model.model === "opus").length,
      1,
    );
    assert.equal(bySlug.get("opus")?.source, "~/.claude/settings.json");
    assert.equal(bySlug.get("opus")?.label, "Claude · Opus");

    for (const model of result.models) {
      assert.deepEqual(model.supportedEfforts, [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]);
      assert.equal(model.defaultEffort, "medium");
    }

    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes(apiKeyMarker));
    assert.ok(!serialized.includes(otherEnvMarker));
    assert.ok(!serialized.includes("ANTHROPIC_API_KEY"));
    assert.ok(!serialized.includes("ANTHROPIC_AUTH_TOKEN"));

    // Settings with only a single active model returns only that model and is
    // not treated as an authoritative catalog.
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ model: "opus" }, null, 2),
      "utf8",
    );
    const singleActive = await discoverModels(config, {
      harnessIds: ["claude"],
      env,
    });
    assert.deepEqual(
      singleActive.models.map((model) => model.model),
      ["opus"],
    );
    assert.equal(singleActive.harnesses[0]?.authoritativeCatalog, false);
    assert.deepEqual(singleActive.harnesses[0]?.sources, [
      "~/.claude/settings.json",
    ]);

    // settings.json exists with no model fields: standard aliases fall back.
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2), "utf8");
    const emptySettings = await discoverModels(config, {
      harnessIds: ["claude"],
      env,
    });
    assert.deepEqual(
      emptySettings.models.map((model) => model.model).sort(),
      ["haiku", "opus", "sonnet"],
    );
    assert.equal(emptySettings.harnesses[0]?.authoritativeCatalog, false);
    assert.deepEqual(emptySettings.harnesses[0]?.sources, [
      "~/.claude/settings.json",
      "claude aliases",
    ]);

    // Installed binary without settings still exposes standard aliases.
    const home2 = tmpDir("harnesses-disc-claude-bin-");
    try {
      const env2 = isolatedEnv(home2);
      const config2 = configWithHarnesses(env2, {
        claude: {
          id: "claude",
          type: "claude",
          displayName: "Claude Code",
          enabled: true,
          command: process.execPath,
        },
      });
      const result2 = await discoverModels(config2, {
        harnessIds: ["claude"],
        env: env2,
      });
      assert.deepEqual(
        result2.models.map((model) => model.model).sort(),
        ["haiku", "opus", "sonnet"],
      );
      assert.equal(result2.harnesses[0]?.authoritativeCatalog, false);
    } finally {
      fs.rmSync(home2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Claude discovery parses modelPicker options, modelSettings effortLevel, and replaceBuiltInOptions", async () => {
  const home = tmpDir("harnesses-disc-claude-picker-");
  try {
    const env = isolatedEnv(home);
    const claudeDir = path.join(home, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsPath = path.join(claudeDir, "settings.json");
    const secretMarker = "sk-ant-picker-secret-marker";
    const pickerOptions = [
      {
        model: "claude-opus-5-6",
        label: "Claude Opus 5.6",
        description: "Most capable",
      },
      {
        model: "claude-sonnet-5-6",
        label: "Claude Sonnet 5.6",
        description: "Balanced",
      },
      {
        model: "claude-fable-5-2",
        label: "Claude Fable 5.2",
        description: "Creative",
      },
      {
        model: "auto/claude-haiku-5-5",
        label: "Claude Haiku 5.5",
        description: "Fast",
      },
    ];
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          model: "opus",
          modelPicker: {
            replaceBuiltInOptions: true,
            options: pickerOptions,
          },
          modelSettings: {
            "claude-opus-5-6": { effortLevel: "high" },
            // Case-insensitive key fallback for modelSettings lookup.
            "CLAUDE-SONNET-5-6": { effortLevel: "low" },
          },
          env: {
            ANTHROPIC_API_KEY: secretMarker,
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const config = configWithHarnesses(env, {
      claude: {
        id: "claude",
        type: "claude",
        displayName: "Claude Code",
        enabled: false,
        command: missingCommand(home, "claude"),
      },
    });
    const result = await discoverModels(config, {
      harnessIds: ["claude"],
      env,
    });
    assert.equal(result.harnesses[0]?.error, null);
    assert.equal(result.harnesses[0]?.authoritativeCatalog, true);
    assert.deepEqual(result.harnesses[0]?.sources, ["~/.claude/settings.json"]);
    const bySlug = new Map(result.models.map((model) => [model.model, model]));
    // Bare built-in "opus" from data.model is skipped because picker replaces built-ins.
    assert.deepEqual(
      result.models.map((model) => model.model).sort(),
      [
        "auto/claude-haiku-5-5",
        "claude-fable-5-2",
        "claude-opus-5-6",
        "claude-sonnet-5-6",
      ],
    );
    assert.ok(!bySlug.has("opus"));
    assert.ok(!bySlug.has("sonnet"));
    assert.ok(!bySlug.has("haiku"));
    assert.equal(bySlug.get("claude-opus-5-6")?.label, "Claude · Opus 5.6");
    // Harness-prefixed model ids must not be double-prefixed in suggestedId.
    assert.equal(
      bySlug.get("claude-opus-5-6")?.suggestedId,
      "claude-opus-5-6",
    );
    assert.equal(
      bySlug.get("claude-sonnet-5-6")?.suggestedId,
      "claude-sonnet-5-6",
    );
    assert.equal(bySlug.get("claude-opus-5-6")?.defaultEffort, "high");
    assert.equal(bySlug.get("claude-sonnet-5-6")?.label, "Claude · Sonnet 5.6");
    assert.equal(bySlug.get("claude-sonnet-5-6")?.defaultEffort, "low");
    assert.equal(bySlug.get("claude-fable-5-2")?.label, "Claude · Fable 5.2");
    assert.equal(bySlug.get("claude-fable-5-2")?.defaultEffort, "medium");
    assert.equal(
      bySlug.get("auto/claude-haiku-5-5")?.label,
      "Claude · Haiku 5.5",
    );
    assert.ok(!JSON.stringify(result).includes(secretMarker));

    // replaceBuiltInOptions false keeps data.model alongside picker options.
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          model: "opus",
          modelPicker: {
            replaceBuiltInOptions: false,
            options: pickerOptions,
          },
          modelSettings: {
            "claude-opus-5-6": { effortLevel: "high" },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    const keepBuiltIn = await discoverModels(config, {
      harnessIds: ["claude"],
      env,
    });
    assert.equal(keepBuiltIn.harnesses[0]?.authoritativeCatalog, true);
    assert.deepEqual(
      keepBuiltIn.models.map((model) => model.model).sort(),
      [
        "auto/claude-haiku-5-5",
        "claude-fable-5-2",
        "claude-opus-5-6",
        "claude-sonnet-5-6",
        "opus",
      ],
    );
    // Still no fallback aliases appended beyond configured data.model.
    assert.ok(!keepBuiltIn.models.some((model) => model.model === "sonnet"));
    assert.ok(!keepBuiltIn.models.some((model) => model.model === "haiku"));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Gemini discovery
// ---------------------------------------------------------------------------

test("Gemini discovery returns only the explicit configured model, falling back to presets when unset", async () => {
  const home = tmpDir("harnesses-disc-gemini-");
  try {
    const env = isolatedEnv(home);
    const geminiDir = path.join(home, ".gemini");
    fs.mkdirSync(geminiDir, { recursive: true });
    const settingsPath = path.join(geminiDir, "settings.json");
    fs.writeFileSync(
      settingsPath,
      `{\n  // explicit user model\n  "model": { "name": "gemini-custom-x" },\n}\n`,
      "utf8",
    );
    const config = configWithHarnesses(env, {
      gemini: {
        id: "gemini",
        type: "gemini",
        displayName: "Gemini CLI",
        enabled: true,
        command: missingCommand(home, "gemini"),
      },
    });
    const result = await discoverModels(config, {
      harnessIds: ["gemini"],
      env,
    });
    assert.equal(result.harnesses[0]?.error, null);
    assert.deepEqual(
      result.models.map((model) => model.model),
      ["gemini-custom-x"],
    );
    const bySlug = new Map(result.models.map((model) => [model.model, model]));
    assert.equal(bySlug.get("gemini-custom-x")?.label, "Gemini · gemini-custom-x");
    assert.deepEqual(result.models[0]?.supportedEfforts, [
      "low",
      "medium",
      "high",
    ]);

    // When settings.json yields no model, presets are exposed as fallback.
    fs.writeFileSync(settingsPath, JSON.stringify({}), "utf8");
    const fallback = await discoverModels(config, {
      harnessIds: ["gemini"],
      env,
    });
    const fallbackSlugs = new Set(fallback.models.map((model) => model.model));
    assert.ok(fallbackSlugs.has("gemini-2.5-pro"));
    assert.ok(fallbackSlugs.has("gemini-2.5-flash"));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("OpenCode discovery with empty {} opencode.json and unavailable CLI is not authoritative", async () => {
  const home = tmpDir("harnesses-disc-opencode-empty-");
  try {
    const env = isolatedEnv(home);
    const configDir = path.join(home, ".config", "opencode");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "opencode.json"),
      JSON.stringify({}),
      "utf8",
    );
    const config = configWithHarnesses(env, {
      opencode: {
        id: "opencode",
        type: "opencode",
        displayName: "OpenCode",
        enabled: true,
        command: missingCommand(home, "opencode"),
      },
    });
    const result = await discoverModels(config, {
      harnessIds: ["opencode"],
      env,
    });
    assert.equal(result.harnesses[0]?.authoritativeCatalog, false);
    assert.equal(result.harnesses[0]?.count, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// OpenCode discovery
// ---------------------------------------------------------------------------

test("OpenCode discovery merges opencode.json entries with mocked opencode models output", async () => {
  const home = tmpDir("harnesses-disc-opencode-");
  try {
    const env = isolatedEnv(home);
    const configDir = path.join(home, ".config", "opencode");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, "opencode.json"),
      JSON.stringify(
        {
          model: "anthropic/claude-sonnet-4",
          small_model: "openai/gpt-4o-mini",
          provider: {
            local: {
              models: {
                "llama-3.1-70b": {},
                "deepseek-v4": {},
              },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    if (process.platform === "win32") {
      const appDataDir = path.join(env.APPDATA ?? "", "opencode");
      fs.mkdirSync(appDataDir, { recursive: true });
      fs.writeFileSync(
        path.join(appDataDir, "opencode.json"),
        JSON.stringify({ model: "win/from-appdata" }, null, 2),
        "utf8",
      );
    }

    const fakeOpencode = createFakeCli(
      path.join(home, "bin"),
      "opencode",
      `process.stdout.write(${JSON.stringify(
        [
          "",
          "anthropic/claude-sonnet-4",
          "local/llama-3.1-70b",
          "google/gemini-2.5-pro",
          "  ",
          "",
        ].join("\n"),
      )});\n`,
    );
    const config = configWithHarnesses(env, {
      opencode: {
        id: "opencode",
        type: "opencode",
        displayName: "OpenCode",
        enabled: true,
        command: fakeOpencode,
      },
    });
    const result = await discoverModels(config, {
      harnessIds: ["opencode"],
      env,
    });
    assert.equal(result.harnesses[0]?.error, null);
    assert.ok(
      result.harnesses[0]?.sources.includes(
        "~/.config/opencode/opencode.json",
      ),
    );
    assert.ok(result.harnesses[0]?.sources.includes("opencode models"));

    const bySlug = new Map(result.models.map((model) => [model.model, model]));
    assert.equal(bySlug.size, 6);
    assert.ok(bySlug.has("anthropic/claude-sonnet-4"));
    assert.ok(bySlug.has("openai/gpt-4o-mini"));
    assert.ok(bySlug.has("local/llama-3.1-70b"));
    assert.ok(bySlug.has("local/deepseek-v4"));
    assert.ok(bySlug.has("google/gemini-2.5-pro"));
    if (process.platform === "win32") {
      assert.ok(bySlug.has("win/from-appdata"));
    }
    assert.equal(
      bySlug.get("google/gemini-2.5-pro")?.source,
      "opencode models",
    );
    assert.equal(
      bySlug.get("anthropic/claude-sonnet-4")?.source,
      "~/.config/opencode/opencode.json",
    );
    for (const model of result.models) {
      assert.equal(model.label, `OpenCode · ${model.model}`);
      assert.deepEqual(model.supportedEfforts, []);
      assert.equal(model.defaultEffort, null);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// alreadyConfigured, unique suggestedId, ModelProfile validation, custom harness
// ---------------------------------------------------------------------------

test("discovery guarantees unique suggestedId, alreadyConfigured detection, and valid ModelProfile conversion", async () => {
  const home = tmpDir("harnesses-disc-contract-");
  try {
    const env = isolatedEnv(home);
    const agentDir = path.join(home, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          magpie: {
            models: [
              { id: "deepseek-flash", name: "DeepSeek Flash", reasoning: true },
              { id: "new-model", name: "New Model", reasoning: true },
              { id: "case-alias", name: "Case Alias", reasoning: true },
              { id: "case-canonical", name: "Case Canonical", reasoning: true },
            ],
          },
        },
      }),
      "utf8",
    );
    const codexHome = path.join(home, ".codex");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      path.join(codexHome, "models.json"),
      JSON.stringify(
        [
          {
            slug: "foo.bar",
            display_name: "Foo Bar",
            supported_reasoning_levels: ["low", "high"],
          },
          {
            slug: "foo/bar",
            display_name: "Foo Slash Bar",
            supported_reasoning_levels: ["low", "high"],
          },
        ],
        null,
        2,
      ),
      "utf8",
    );

    const config = configWithHarnesses(env, {
      pi: {
        id: "pi",
        type: "pi",
        displayName: "Pi CLI",
        enabled: true,
        command: missingCommand(home, "pi"),
      },
      codex: {
        id: "codex",
        type: "codex",
        displayName: "Codex CLI",
        enabled: true,
      },
    });
    config.models = [
      {
        id: "pi-magpie-new-model",
        label: "Occupied ID",
        harness: "pi",
        model: "other-unrelated",
        role: "both",
      },
      {
        id: "existing-flash",
        label: "Existing Flash",
        harness: "pi",
        model: "magpie/deepseek-flash",
        role: "both",
      },
      {
        id: "alias-case-profile",
        label: "Alias Case",
        harness: "pi",
        model: "different-model",
        aliases: ["MAGPIE/CASE-ALIAS"],
        role: "both",
      },
      {
        id: "canonical-case-profile",
        label: "Canonical Case",
        harness: "pi",
        model: "MAGPIE/CASE-CANONICAL",
        role: "both",
      },
    ];
    config.defaultExecutionProfile = "existing-flash";
    config.defaultAdvisorProfile = "existing-flash";

    const result = await discoverModels(config, {
      harnessIds: ["pi", "codex"],
      env,
    });

    const allIds = [
      ...config.models.map((profile) => profile.id.toLowerCase()),
      ...result.models.map((model) => model.suggestedId.toLowerCase()),
    ];
    assert.equal(new Set(allIds).size, allIds.length);
    for (const model of result.models) {
      assert.ok(model.suggestedId.length > 0);
      assert.match(model.suggestedId, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      assert.ok(
        !config.models.some((profile) => profile.id === model.suggestedId),
      );
      assertValidEffortContract(model);
    }

    const bySlug = new Map(result.models.map((model) => [model.model, model]));
    assert.equal(bySlug.get("magpie/deepseek-flash")?.alreadyConfigured, true);
    assert.equal(bySlug.get("magpie/new-model")?.alreadyConfigured, false);
    // Alias-only profile must NOT mark another slug as alreadyConfigured.
    assert.equal(bySlug.get("magpie/case-alias")?.alreadyConfigured, false);
    // Canonical model matching stays case-insensitive for the same harness.
    assert.equal(
      bySlug.get("magpie/case-canonical")?.alreadyConfigured,
      true,
    );
    // Existing profile id collision increments the suffix.
    assert.equal(
      bySlug.get("magpie/new-model")?.suggestedId,
      "pi-magpie-new-model-2",
    );
    // Duplicate slugified model names still get unique ids.
    const fooDot = bySlug.get("foo.bar")?.suggestedId;
    const fooSlash = bySlug.get("foo/bar")?.suggestedId;
    assert.ok(fooDot);
    assert.ok(fooSlash);
    assert.notEqual(fooDot, fooSlash);
    assert.equal(fooSlash, `${fooDot}-2`);

    // Convert every discovered model into a ModelProfile and validate the config.
    const converted: ModelProfile[] = result.models.map((model) => {
      const profile: ModelProfile = {
        id: model.suggestedId,
        label: model.label,
        harness: model.harness,
        model: model.model,
        role: "both",
        supportedEfforts: [...model.supportedEfforts],
      };
      if (model.defaultEffort !== null) {
        profile.defaultEffort = model.defaultEffort;
      }
      return profile;
    });
    const nextConfig: UserConfig = {
      ...config,
      models: [...config.models, ...converted],
    };
    assert.doesNotThrow(() => validateUserConfig(nextConfig));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("custom harnesses return count 0 and error null without touching files", async () => {
  const home = tmpDir("harnesses-disc-custom-");
  try {
    const env = isolatedEnv(home);
    const config = configWithHarnesses(env, {
      "custom-echo": {
        id: "custom-echo",
        type: "custom",
        displayName: "Custom Echo",
        enabled: true,
        command: process.execPath,
      },
    });
    const result = await discoverModels(config, {
      harnessIds: ["custom-echo"],
      env,
    });
    assert.deepEqual(result.models, []);
    assert.equal(result.harnesses.length, 1);
    assert.equal(result.harnesses[0]?.harness, "custom-echo");
    assert.equal(result.harnesses[0]?.harnessType, "custom");
    assert.equal(result.harnesses[0]?.count, 0);
    assert.equal(result.harnesses[0]?.error, null);
    assert.deepEqual(result.harnesses[0]?.sources, []);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// RPC: app_discover_models
// ---------------------------------------------------------------------------

function asSingle(
  response: JsonRpcResponse | JsonRpcResponse[] | null,
): JsonRpcResponse {
  assert.ok(response, "expected a response");
  assert.ok(!Array.isArray(response), "expected a single response");
  return response;
}

async function callTool(
  server: OrchestratorServer,
  id: number,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const response = asSingle(
    await server.handleMessage({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  );
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result as Record<string, any>;
}

test("app_discover_models is app-only and works through OrchestratorServer RPC", async () => {
  const home = tmpDir("harnesses-disc-rpc-");
  try {
    const env = isolatedEnv(home);
    const dshDir = path.join(home, ".dsh", "profiles", "desktop");
    fs.mkdirSync(dshDir, { recursive: true });
    const secretMarker = "rpc-dsh-secret-marker";
    fs.writeFileSync(
      path.join(dshDir, "cordis.patch.yml"),
      [
        "- id: llm-pi-ai",
        "  config:",
        "    providers:",
        "      magpie:",
        `        apiKey: !!js/process.env.${secretMarker}`,
        "        models:",
        '          - id: "group/deepseek-v4.1-flash-1214"',
        '            name: "DeepSeek Flash"',
        "            reasoningEfforts:",
        "              low: low",
        "              high: high",
        "              max: max",
        "",
      ].join("\n"),
      "utf8",
    );

    const config = defaultUserConfig(env);
    config.harnesses.dsh = {
      id: "dsh",
      type: "dsh",
      displayName: "DeepSeek Harness",
      enabled: true,
      inheritDesktopProviders: true,
    };
    saveUserConfig(config, {
      configPath: path.join(env.HARNESSES_DATA_DIR ?? home, "config.json"),
      env,
    });

    const definition = TOOL_DEFINITIONS.find(
      (tool) => tool.name === "app_discover_models",
    );
    assert.ok(definition);
    assert.deepEqual(
      (definition._meta as Record<string, any>).ui.visibility,
      ["app"],
    );
    assert.ok(
      (definition.inputSchema as Record<string, any>).properties.harness_ids,
    );

    const server = new OrchestratorServer({ env, disableHistory: true });
    try {
      const result = await callTool(server, 1, "app_discover_models", {
        harness_ids: ["dsh"],
      });
      assert.notEqual(result.isError, true);
      const structured = result.structuredContent as ModelDiscoveryResult;
      assert.ok(structured);
      assert.equal(structured.harnesses.length, 1);
      assert.equal(structured.harnesses[0]?.harness, "dsh");
      assert.equal(structured.harnesses[0]?.count, 1);
      assert.equal(
        structured.models[0]?.model,
        "magpie/group/deepseek-v4.1-flash-1214",
      );
      assert.deepEqual(structured.models[0]?.supportedEfforts, [
        "low",
        "high",
        "max",
      ]);
      const parsedText = JSON.parse(String(result.content?.[0]?.text));
      assert.deepEqual(parsedText, structured);
      assert.ok(!String(result.content?.[0]?.text).includes(secretMarker));

      const filtered = await callTool(server, 2, "app_discover_models", {
        harness_ids: ["ghost-harness"],
      });
      const filteredStructured =
        filtered.structuredContent as ModelDiscoveryResult;
      assert.equal(filteredStructured.models.length, 0);
      assert.match(
        String(filteredStructured.harnesses[0]?.error),
        /Unknown harness id 'ghost-harness'/,
      );
    } finally {
      server.shutdown();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("discovery rejects secret-like CLI stdout lines and redacts external env paths", async () => {
  const home = tmpDir("harnesses-disc-sec-");
  const externalDir = tmpDir("harnesses-ext-secret-dir-");
  try {
    const piParsed = parsePiListModelsOutput([
      "provider  model  context  max-out  thinking  images",
      "openai    gpt-5  200K     32K      yes       yes",
      "API_KEY=sk-1234567890  secret",
      "leak      sk-secret-token-99999  100K  10K  yes  no",
      "url       https://secret.internal/v1  100K  10K  yes  no",
      "prose     not-a-table  col3  col4  maybe-prose  no",
    ].join("\n"));
    assert.deepEqual(
      piParsed.map((m) => m.model),
      ["openai/gpt-5"],
    );

    const ocParsed = parseOpenCodeModelsOutput([
      "openai/gpt-5",
      "https://api.example.com/v1/models",
      "TOKEN=abc/def",
      "leak/sk-secret-token-99999",
      "sk-secret-provider/model",
    ].join("\n"));
    assert.deepEqual(
      ocParsed.map((m) => m.model),
      ["openai/gpt-5"],
    );

    // External DSH_HOME outside home must not leak full absolute path in source.
    const desktopDir = path.join(externalDir, "profiles", "desktop");
    fs.mkdirSync(desktopDir, { recursive: true });
    fs.writeFileSync(
      path.join(desktopDir, "cordis.patch.yml"),
      [
        "- id: agent-default-model",
        "  config:",
        "    provider: custom",
        "    model: safe-model",
      ].join("\n"),
      "utf8",
    );
    const env = { ...isolatedEnv(home), DSH_HOME: externalDir };
    const cfg = configWithHarnesses(env, {
      dsh: {
        id: "dsh",
        type: "dsh",
        displayName: "DeepSeek Harness",
        enabled: true,
        inheritDesktopProviders: true,
      },
    });
    const res = await discoverModels(cfg, { harnessIds: ["dsh"], env });
    assert.equal(res.models.length, 1);
    assert.equal(res.models[0]?.model, "custom/safe-model");
    const serialized = JSON.stringify(res);
    assert.ok(!serialized.includes(path.basename(externalDir)));
    assert.equal(res.models[0]?.source, "cordis.patch.yml");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(externalDir, { recursive: true, force: true });
  }
});

test("app_discover_models caches full scans and refreshes on force: true", async () => {
  const home = tmpDir("harnesses-disc-cache-");
  try {
    const env = isolatedEnv(home);
    const dshDir = path.join(home, ".dsh", "profiles", "headless");
    fs.mkdirSync(dshDir, { recursive: true });
    const patchPath = path.join(dshDir, "cordis.patch.yml");
    fs.writeFileSync(
      patchPath,
      [
        "- id: agent-default-model",
        "  config:",
        "    provider: custom",
        "    model: cached-model-v1",
      ].join("\n"),
      "utf8",
    );

    const config = defaultUserConfig(env);
    config.harnesses.dsh = {
      ...config.harnesses.dsh!,
      enabled: true,
    };
    saveUserConfig(config, {
      configPath: path.join(env.HARNESSES_DATA_DIR ?? home, "config.json"),
      env,
    });

    const server = new OrchestratorServer({ env, disableHistory: true });
    try {
      const cfgRes = await callTool(server, 1, "app_get_config", {
        prewarm: true,
      });
      assert.notEqual(cfgRes.isError, true);

      const first = await callTool(server, 2, "app_discover_models", {});
      const firstModels = (first.structuredContent as ModelDiscoveryResult)
        .models;
      assert.ok(
        firstModels.some((m) => m.model === "custom/cached-model-v1"),
      );

      // Modify the file on disk: cached call returns v1, force: true sees v2.
      fs.writeFileSync(
        patchPath,
        [
          "- id: agent-default-model",
          "  config:",
          "    provider: custom",
          "    model: refreshed-model-v2",
        ].join("\n"),
        "utf8",
      );

      const cached = await callTool(server, 3, "app_discover_models", {});
      const cachedModels = (cached.structuredContent as ModelDiscoveryResult)
        .models;
      assert.ok(
        cachedModels.some((m) => m.model === "custom/cached-model-v1"),
      );

      const forced = await callTool(server, 4, "app_discover_models", {
        force: true,
      });
      const forcedModels = (forced.structuredContent as ModelDiscoveryResult)
        .models;
      assert.ok(
        forcedModels.some((m) => m.model === "custom/refreshed-model-v2"),
      );
    } finally {
      await server.shutdownAndWait();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Audit fixes: alias matching, Codex explicit catalog, xhigh, generic JSON
// precedence/authoritativeCatalog, suggestedId, CLAUDE_CONFIG_DIR, modelPicker
// ---------------------------------------------------------------------------

test("isAlreadyConfigured ignores aliases and matches canonical model case-insensitively", async () => {
  const home = tmpDir("harnesses-disc-alias-only-");
  try {
    const env = isolatedEnv(home);
    const agentDir = path.join(home, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          magpie: {
            models: [
              { id: "alias-target", name: "Alias Target", reasoning: false },
              { id: "canonical-target", name: "Canonical Target", reasoning: false },
            ],
          },
        },
      }),
      "utf8",
    );
    const config = configWithHarnesses(env, {
      pi: {
        id: "pi",
        type: "pi",
        displayName: "Pi CLI",
        enabled: false,
        command: missingCommand(home, "pi"),
      },
    });
    config.models = [
      {
        id: "alias-only",
        label: "Alias Only",
        harness: "pi",
        model: "unrelated-model",
        aliases: ["magpie/alias-target"],
        role: "both",
      },
      {
        id: "canonical",
        label: "Canonical",
        harness: "pi",
        model: "MAGPIE/CANONICAL-TARGET",
        role: "both",
      },
    ];
    const result = await discoverModels(config, { harnessIds: ["pi"], env });
    const bySlug = new Map(result.models.map((model) => [model.model, model]));
    assert.equal(bySlug.get("magpie/alias-target")?.alreadyConfigured, false);
    assert.equal(
      bySlug.get("magpie/canonical-target")?.alreadyConfigured,
      true,
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Codex explicit model_catalog_json missing or corrupt never falls back to stale caches or marks authoritative", async () => {
  const home = tmpDir("harnesses-disc-codex-explicit-");
  try {
    const env = isolatedEnv(home);
    const config = configWithHarnesses(env, {
      codex: {
        id: "codex",
        type: "codex",
        displayName: "Codex CLI",
        enabled: true,
      },
    });

    const staleCache = {
      models: [
        {
          slug: "stale-cache-model",
          display_name: "Stale Cache",
          supported_reasoning_levels: ["low", "high"],
        },
      ],
    };
    const staleJson = {
      models: [
        {
          slug: "stale-json-model",
          display_name: "Stale JSON",
          supported_reasoning_levels: ["medium", "high"],
        },
      ],
    };

    // Missing explicit catalog: no cache fallback, clear error, not authoritative.
    const missingHome = path.join(home, "codex-missing");
    fs.mkdirSync(missingHome, { recursive: true });
    fs.writeFileSync(
      path.join(missingHome, "config.toml"),
      [
        'model = "active-only"',
        'model_catalog_json = "missing-catalog.json"',
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(missingHome, "models_cache.json"),
      JSON.stringify(staleCache),
      "utf8",
    );
    fs.writeFileSync(
      path.join(missingHome, "models.json"),
      JSON.stringify(staleJson),
      "utf8",
    );
    const missingResult = await discoverModels(config, {
      harnessIds: ["codex"],
      env: { ...env, CODEX_HOME: missingHome },
    });
    assert.deepEqual(
      missingResult.models.map((model) => model.model),
      ["active-only"],
    );
    assert.equal(missingResult.harnesses[0]?.authoritativeCatalog, false);
    assert.match(
      String(missingResult.harnesses[0]?.error),
      /Configured model_catalog_json not found/,
    );
    assert.ok(
      !missingResult.harnesses[0]?.sources.some((source) =>
        source.includes("models_cache.json") || source.includes("models.json"),
      ),
    );

    // Corrupt explicit catalog: parse error, no cache fallback, not authoritative.
    const corruptHome = path.join(home, "codex-corrupt");
    fs.mkdirSync(corruptHome, { recursive: true });
    fs.writeFileSync(
      path.join(corruptHome, "config.toml"),
      [
        'model = "active-only"',
        'model_catalog_json = "corrupt-catalog.json"',
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(corruptHome, "corrupt-catalog.json"),
      "{ not valid json",
      "utf8",
    );
    fs.writeFileSync(
      path.join(corruptHome, "models_cache.json"),
      JSON.stringify(staleCache),
      "utf8",
    );
    const corruptResult = await discoverModels(config, {
      harnessIds: ["codex"],
      env: { ...env, CODEX_HOME: corruptHome },
    });
    assert.deepEqual(
      corruptResult.models.map((model) => model.model),
      ["active-only"],
    );
    assert.equal(corruptResult.harnesses[0]?.authoritativeCatalog, false);
    assert.match(
      String(corruptResult.harnesses[0]?.error),
      /Failed to parse/,
    );
    assert.ok(
      !corruptResult.harnesses[0]?.sources.some((source) =>
        source.includes("models_cache.json"),
      ),
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("default Claude profiles and discovery include xhigh effort", async () => {
  const defaults = defaultUserConfig({});
  for (const id of ["claude-sonnet", "claude-opus"]) {
    const profile = defaults.models.find((entry) => entry.id === id);
    assert.ok(profile, `expected default profile '${id}'`);
    assert.deepEqual(profile?.supportedEfforts, [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  }
});

test("generic JSON discovery prefers canonical id over display name and only marks authoritative when models parse", async () => {
  assert.deepEqual(
    parseCopilotConfigJson(
      JSON.stringify({ model: { name: "GPT 5", id: "gpt-5" } }),
      { source: "fixture" },
    ).map((model) => model.model),
    ["gpt-5"],
  );

  const home = tmpDir("harnesses-disc-generic-json-");
  try {
    const env = isolatedEnv(home);
    const copilotDir = path.join(home, ".copilot");
    fs.mkdirSync(copilotDir, { recursive: true });
    const configPath = path.join(copilotDir, "config.json");
    const config = configWithHarnesses(env, {
      copilot: {
        id: "copilot",
        type: "copilot",
        displayName: "Copilot",
        enabled: false,
        command: missingCommand(home, "copilot"),
      },
    });

    // Empty JSON object: file exists but no models parsed -> not authoritative.
    fs.writeFileSync(configPath, JSON.stringify({}), "utf8");
    const empty = await discoverModels(config, {
      harnessIds: ["copilot"],
      env,
    });
    assert.equal(empty.harnesses[0]?.authoritativeCatalog, false);

    // Malformed JSON: file exists but parse failed -> not authoritative.
    fs.writeFileSync(configPath, "{ broken", "utf8");
    const malformed = await discoverModels(config, {
      harnessIds: ["copilot"],
      env,
    });
    assert.equal(malformed.harnesses[0]?.authoritativeCatalog, false);
    assert.match(String(malformed.harnesses[0]?.error), /Failed to parse/);

    // Lone scalar model object is an active default, NOT a catalog -> not authoritative.
    fs.writeFileSync(
      configPath,
      JSON.stringify({ model: { name: "GPT 5", id: "gpt-5" } }),
      "utf8",
    );
    const valid = await discoverModels(config, {
      harnessIds: ["copilot"],
      env,
    });
    assert.equal(valid.harnesses[0]?.authoritativeCatalog, false);
    const validModels = valid.models.map((model) => model.model);
    assert.ok(validModels.includes("gpt-5"));
    assert.ok(!validModels.includes("GPT 5"));

    // Explicit model array key IS a catalog -> authoritative.
    fs.writeFileSync(
      configPath,
      JSON.stringify({ model: "gpt-5", models: ["gpt-5", "gpt-5-mini"] }),
      "utf8",
    );
    const listCatalog = await discoverModels(config, {
      harnessIds: ["copilot"],
      env,
    });
    assert.equal(listCatalog.harnesses[0]?.authoritativeCatalog, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Claude discovery honors CLAUDE_CONFIG_DIR", async () => {
  const home = tmpDir("harnesses-disc-claude-dir-");
  try {
    const env = isolatedEnv(home);
    const customDir = path.join(home, "custom-claude-config");
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(
      path.join(customDir, "settings.json"),
      JSON.stringify({ availableModels: ["claude-custom-1"] }),
      "utf8",
    );
    // Also place a default ~/.claude/settings.json that must be ignored.
    const defaultDir = path.join(home, ".claude");
    fs.mkdirSync(defaultDir, { recursive: true });
    fs.writeFileSync(
      path.join(defaultDir, "settings.json"),
      JSON.stringify({ availableModels: ["claude-default-1"] }),
      "utf8",
    );
    const config = configWithHarnesses(env, {
      claude: {
        id: "claude",
        type: "claude",
        displayName: "Claude Code",
        enabled: false,
        command: missingCommand(home, "claude"),
      },
    });
    const result = await discoverModels(config, {
      harnessIds: ["claude"],
      env: { ...env, CLAUDE_CONFIG_DIR: customDir },
    });
    assert.deepEqual(
      result.models.map((model) => model.model),
      ["claude-custom-1"],
    );
    assert.deepEqual(result.harnesses[0]?.sources, [
      "~/custom-claude-config/settings.json",
    ]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Claude all-invalid modelPicker options do not suppress fallback aliases or mark authoritative", async () => {
  const home = tmpDir("harnesses-disc-claude-invalid-picker-");
  try {
    const env = isolatedEnv(home);
    const claudeDir = path.join(home, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, "settings.json"),
      JSON.stringify({
        modelPicker: {
          replaceBuiltInOptions: true,
          options: [{ model: "" }, { label: "no model" }, { model: 42 }, null],
        },
      }),
      "utf8",
    );
    const config = configWithHarnesses(env, {
      claude: {
        id: "claude",
        type: "claude",
        displayName: "Claude Code",
        enabled: false,
        command: missingCommand(home, "claude"),
      },
    });
    const result = await discoverModels(config, {
      harnessIds: ["claude"],
      env,
    });
    assert.equal(result.harnesses[0]?.authoritativeCatalog, false);
    assert.deepEqual(
      result.models.map((model) => model.model).sort(),
      ["haiku", "opus", "sonnet"],
    );
    assert.ok(result.harnesses[0]?.sources.includes("claude aliases"));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Copilot JSONC config with comments, URLs, and trailing commas parses cleanly", async () => {
  const home = tmpDir("harnesses-disc-copilot-jsonc-");
  try {
    const env = isolatedEnv(home);
    const copilotDir = path.join(home, ".copilot");
    fs.mkdirSync(copilotDir, { recursive: true });
    fs.writeFileSync(
      path.join(copilotDir, "config.json"),
      [
        "{",
        "  // Copilot CLI default model (line comment with \"quote\")",
        '  "model": "gpt-5.2-jsonc", // trailing line comment',
        "  /* block comment with braces { } and comma , */",
        '  "baseUrl": "https://api.githubcopilot.com/v1", // URL must keep //',
        '  "models": [',
        '    "gpt-5.2-jsonc-alt", // first model',
        "  ],",
        "}",
      ].join("\n"),
      "utf8",
    );
    const config = configWithHarnesses(env, {
      copilot: {
        id: "copilot",
        type: "copilot",
        displayName: "Copilot",
        enabled: true,
        command: missingCommand(home, "copilot"),
      },
    });
    const result = await discoverModels(config, {
      harnessIds: ["copilot"],
      env,
    });
    assert.equal(result.harnesses[0]?.error, null);
    assert.equal(result.harnesses[0]?.authoritativeCatalog, true);
    const slugs = result.models.map((model) => model.model);
    assert.ok(slugs.includes("gpt-5.2-jsonc"), JSON.stringify(slugs));
    assert.ok(slugs.includes("gpt-5.2-jsonc-alt"));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("app_discover_models draft_harnesses discovers unsaved toggles/additions without persisting or leaking secrets", async () => {
  const home = tmpDir("harnesses-disc-draft-");
  try {
    const env = isolatedEnv(home);
    const desktopDir = path.join(home, ".dsh", "profiles", "desktop");
    fs.mkdirSync(desktopDir, { recursive: true });
    fs.writeFileSync(
      path.join(desktopDir, "cordis.patch.yml"),
      [
        "- id: agent-default-model",
        "  config:",
        "    provider: draft-provider",
        "    model: draft-only-model",
        "",
      ].join("\n"),
      "utf8",
    );
    const geminiDir = path.join(home, ".gemini");
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.writeFileSync(
      path.join(geminiDir, "settings.json"),
      JSON.stringify({ model: "gemini-draft-configured" }),
      "utf8",
    );

    const secretValue = "sk-draft-harness-secret-1234567890";
    const config = defaultUserConfig(env);
    config.harnesses.dsh = {
      ...config.harnesses.dsh!,
      id: "dsh",
      type: "dsh",
      enabled: true,
      inheritDesktopProviders: false,
    };
    if (!config.harnesses.gemini) {
      config.harnesses.gemini = {
        id: "gemini",
        type: "gemini",
        displayName: "Gemini CLI",
        enabled: false,
        command: missingCommand(home, "gemini"),
      };
    }
    config.harnesses.gemini.enabled = false;
    config.harnesses.gemini.command = missingCommand(home, "gemini");
    config.harnesses.pi!.env = { API_KEY: secretValue };
    const configPath = path.join(home, "data", "config.json");
    saveUserConfig(config, { configPath, env });

    const definition = TOOL_DEFINITIONS.find(
      (tool) => tool.name === "app_discover_models",
    );
    assert.ok(
      (definition?.inputSchema as Record<string, any>).properties.draft_harnesses,
    );

    const server = new OrchestratorServer({ env, disableHistory: true });
    try {
      // Baseline: desktop model not discovered when inheritDesktopProviders is false.
      const baseline = await callTool(server, 1, "app_discover_models", {
        harness_ids: ["dsh"],
      });
      assert.ok(
        !(baseline.structuredContent as ModelDiscoveryResult).models.some(
          (m) => m.model === "draft-provider/draft-only-model",
        ),
      );

      // Draft override toggles inheritDesktopProviders on for an existing harness.
      const draftDsh = await callTool(server, 2, "app_discover_models", {
        harness_ids: ["dsh"],
        draft_harnesses: {
          dsh: {
            ...config.harnesses.dsh,
            inheritDesktopProviders: true,
          },
        },
      });
      const draftDshModels = (draftDsh.structuredContent as ModelDiscoveryResult).models;
      assert.ok(
        draftDshModels.some((m) => m.model === "draft-provider/draft-only-model"),
      );

      // Draft enables a disabled harness with masked secret env restored.
      const draftGemini = await callTool(server, 3, "app_discover_models", {
        draft_harnesses: {
          gemini: {
            ...config.harnesses.gemini,
            enabled: true,
          },
          pi: {
            ...config.harnesses.pi,
            env: { API_KEY: "••••••••" },
          },
        },
      });
      assert.notEqual(draftGemini.isError, true, JSON.stringify(draftGemini));
      const draftGeminiStructured = draftGemini.structuredContent as ModelDiscoveryResult;
      assert.ok(
        draftGeminiStructured.models.some(
          (m) => m.model === "gemini-draft-configured",
        ),
      );
      assert.ok(!JSON.stringify(draftGemini).includes(secretValue));

      // configStore and disk config were never mutated.
      const persisted = JSON.parse(fs.readFileSync(configPath, "utf8")) as UserConfig;
      assert.equal(persisted.harnesses.dsh?.inheritDesktopProviders, false);
      assert.equal(persisted.harnesses.gemini?.enabled, false);
      assert.equal(persisted.harnesses.pi?.env?.API_KEY, secretValue);
    } finally {
      await server.shutdownAndWait();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
