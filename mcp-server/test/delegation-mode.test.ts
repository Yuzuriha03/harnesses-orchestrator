import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DELEGATION_MODES,
  defaultUserConfig,
  validateUserConfig,
  type UserConfig,
} from "../src/user-config.ts";
import { OrchestratorServer } from "../src/server.ts";
import type { JsonRpcResponse } from "../src/types.ts";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function callTool(
  server: OrchestratorServer,
  id: number,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const response = (await server.handleMessage({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  })) as JsonRpcResponse | JsonRpcResponse[] | null;
  assert.ok(response && !Array.isArray(response), "expected a single response");
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result as Record<string, any>;
}

test("DELEGATION_MODES exports the three supported modes", () => {
  assert.deepEqual([...DELEGATION_MODES], [
    "on-demand",
    "prefer-workers",
    "strict-workers",
  ]);
});

test("defaultUserConfig defaults policy.delegationMode to on-demand", () => {
  const config = defaultUserConfig({});
  assert.equal(config.policy.delegationMode, "on-demand");
});

test("validateUserConfig defaults delegationMode for legacy configs and preserves valid values", () => {
  const base = defaultUserConfig({});

  const withoutPolicy: Record<string, any> = { ...base };
  delete withoutPolicy.policy;
  assert.equal(
    validateUserConfig(withoutPolicy).policy.delegationMode,
    "on-demand",
  );

  const partialPolicy = validateUserConfig({
    ...base,
    policy: { advisorReviewMode: "always" },
  });
  assert.equal(partialPolicy.policy.delegationMode, "on-demand");

  for (const mode of DELEGATION_MODES) {
    const validated = validateUserConfig({
      ...base,
      policy: { ...base.policy, delegationMode: mode },
    });
    assert.equal(validated.policy.delegationMode, mode);
  }
});

test("validateUserConfig rejects invalid delegationMode values with descriptive errors", () => {
  const base = defaultUserConfig({});
  for (const value of ["always", "strict", 1, null, true, ["on-demand"]]) {
    assert.throws(
      () =>
        validateUserConfig({
          ...base,
          policy: { ...base.policy, delegationMode: value },
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /policy\.delegationMode/);
        assert.match(error.message, /on-demand/);
        assert.match(error.message, /prefer-workers/);
        assert.match(error.message, /strict-workers/);
        return true;
      },
      `expected delegationMode ${JSON.stringify(value)} to be rejected`,
    );
  }
});

test("ListHarnesses exposes policy.delegationMode and reflects app_save_config updates", async () => {
  const dir = tmpDir("harnesses-delegation-mode-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const initial = await callTool(server, 1, "ListHarnesses");
    assert.notEqual(initial.isError, true);
    const initialStructured = initial.structuredContent as Record<string, any>;
    assert.equal(initialStructured.policy.delegationMode, "on-demand");

    const got = await callTool(server, 2, "app_get_config");
    const config = got.structuredContent.config as UserConfig;
    assert.equal(config.policy.delegationMode, "on-demand");

    for (const [index, mode] of DELEGATION_MODES.entries()) {
      const edited: UserConfig = structuredClone(config);
      edited.policy = { ...edited.policy, delegationMode: mode };
      const saved = await callTool(server, 3 + index * 2, "app_save_config", {
        config: edited,
      });
      assert.notEqual(saved.isError, true, saved.content?.[0]?.text);
      assert.equal(
        (saved.structuredContent.config as UserConfig).policy.delegationMode,
        mode,
      );

      const listed = await callTool(server, 4 + index * 2, "ListHarnesses");
      assert.notEqual(listed.isError, true);
      const structured = listed.structuredContent as Record<string, any>;
      assert.equal(structured.policy.delegationMode, mode);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
