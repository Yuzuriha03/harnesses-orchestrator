import test from "node:test";
import assert from "node:assert/strict";
import {
  VALID_REASONING_EFFORTS,
  backendForModel,
  canonicalPiModel,
  getDefaultModel,
  isPiModel,
  resolveReasoningEffort,
} from "../src/effort.ts";

test("magpie/deepseek-flash supports only low, high, max", () => {
  for (const effort of ["low", "high", "max"]) {
    const result = resolveReasoningEffort("magpie/deepseek-flash", effort);
    assert.equal(result.error, undefined, `expected ${effort} to be valid`);
    assert.equal(result.effort, effort);
  }
  for (const effort of ["medium", "xhigh", "ultra", "persistent"]) {
    const result = resolveReasoningEffort("magpie/deepseek-flash", effort);
    assert.ok(result.error, `expected ${effort} to be rejected`);
    assert.match(result.error ?? "", /not supported/);
  }
  assert.equal(resolveReasoningEffort("magpie/deepseek-flash", null).effort, "high");
  assert.equal(resolveReasoningEffort("magpie/deepseek-flash", undefined).effort, "high");
});

test("gpt-6.3-astra supports low through persistent", () => {
  for (const effort of VALID_REASONING_EFFORTS) {
    const result = resolveReasoningEffort("gpt-6.3-astra", effort);
    assert.equal(result.error, undefined, `expected ${effort} to be valid`);
    assert.equal(result.effort, effort);
  }
  assert.equal(resolveReasoningEffort("gpt-6.3-astra", null).effort, "medium");
  const invalid = resolveReasoningEffort("gpt-6.3-astra", "turbo");
  assert.ok(invalid.error);
});

test("gpt-6.2-sol supports up to ultra but not persistent", () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max", "ultra"]) {
    const result = resolveReasoningEffort("gpt-6.2-sol", effort);
    assert.equal(result.error, undefined, `expected ${effort} to be valid`);
    assert.equal(result.effort, effort);
  }
  const persistent = resolveReasoningEffort("gpt-6.2-sol", "persistent");
  assert.ok(persistent.error);
  assert.match(persistent.error ?? "", /not supported/);
});

test("model defaults, aliases, and backend routing", () => {
  assert.equal(getDefaultModel({}), "magpie/deepseek-flash");
  assert.equal(
    getDefaultModel({ HARNESSES_DEFAULT_MODEL: "gpt-6.3-astra" }),
    "gpt-6.3-astra",
  );
  assert.equal(
    getDefaultModel({ CODEX_DEFAULT_MODEL: "gpt-6.2-sol" }),
    "gpt-6.2-sol",
  );
  assert.equal(getDefaultModel({ HARNESSES_DEFAULT_MODEL: "  " }), "magpie/deepseek-flash");

  assert.equal(isPiModel("deepseek-flash"), true);
  assert.equal(isPiModel("magpie/deepseek-flash"), true);
  assert.equal(isPiModel("pi:custom/model"), true);
  assert.equal(isPiModel("gpt-6.3-astra"), false);

  assert.equal(canonicalPiModel("deepseek-flash"), "magpie/deepseek-flash");
  assert.equal(canonicalPiModel("pi:custom/model"), "custom/model");
  assert.equal(canonicalPiModel("gpt-6.3-astra"), "gpt-6.3-astra");

  assert.equal(backendForModel("deepseek-flash"), "pi");
  assert.equal(backendForModel("pi:anything"), "pi");
  assert.equal(backendForModel("gpt-6.3-astra"), "codex");
  assert.equal(backendForModel("gpt-6.2-sol"), "codex");
});

test("deepseek-flash alias also validates effort range", () => {
  assert.equal(resolveReasoningEffort("deepseek-flash", "max").effort, "max");
  assert.ok(resolveReasoningEffort("deepseek-flash", "medium").error);
});
