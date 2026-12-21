import test from "node:test";
import assert from "node:assert/strict";
import {
  MODEL_DEFAULT_EFFORT,
  MODEL_SUPPORTED_EFFORTS,
  VALID_REASONING_EFFORTS,
  backendForModel,
  canonicalPiModel,
  compareEffort,
  effortRank,
  getDefaultModel,
  isPiModel,
  resolveReasoningEffort,
} from "../src/effort.ts";

test("VALID_REASONING_EFFORTS is ordered and generic effort helpers work", () => {
  assert.deepEqual(VALID_REASONING_EFFORTS, [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
    "persistent",
  ]);
  assert.equal(effortRank("low"), 0);
  assert.equal(effortRank("unknown"), -1);
  assert.ok(compareEffort("high", "low") > 0);
  assert.ok(compareEffort("low", "high") < 0);
  assert.equal(compareEffort("unknown", "high"), 0);
});

test("hardcoded private model maps are removed and efforts validate generically", () => {
  assert.deepEqual(MODEL_SUPPORTED_EFFORTS, {});
  assert.deepEqual(MODEL_DEFAULT_EFFORT, {});

  for (const effort of VALID_REASONING_EFFORTS) {
    const result = resolveReasoningEffort("some-custom-model", effort);
    assert.equal(result.error, undefined, `expected ${effort} to be valid`);
    assert.equal(result.effort, effort);
  }
  const invalid = resolveReasoningEffort("some-custom-model", "turbo");
  assert.ok(invalid.error);
  assert.match(invalid.error ?? "", /invalid reasoning_effort/);
});

test("getDefaultModel returns configured env model or empty string", () => {
  assert.equal(getDefaultModel({}), "");
  assert.equal(getDefaultModel({ HARNESSES_DEFAULT_MODEL: "  " }), "");
  assert.equal(
    getDefaultModel({ HARNESSES_DEFAULT_MODEL: "codex-default" }),
    "codex-default",
  );
  assert.equal(
    getDefaultModel({ CODEX_DEFAULT_MODEL: "gpt-5.4" }),
    "gpt-5.4",
  );
  assert.equal(
    getDefaultModel({
      HARNESSES_DEFAULT_MODEL: "env-model",
      CODEX_DEFAULT_MODEL: "codex-model",
    }),
    "env-model",
  );
});

test("pi prefix routing and canonicalization", () => {
  assert.equal(isPiModel("pi:custom/model"), true);
  assert.equal(isPiModel("pi-default"), false);
  assert.equal(isPiModel("codex-default"), false);
  assert.equal(canonicalPiModel("pi:custom/model"), "custom/model");
  assert.equal(canonicalPiModel("plain-model"), "plain-model");
  assert.equal(backendForModel("pi:anything"), "pi");
  assert.equal(backendForModel("codex-default"), "codex");
});
