import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attachStdio, OrchestratorServer } from "../src/server.ts";
import { MONITOR_URI } from "../src/config.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

test("stdio loop strips UTF-8 BOM and serves lifecycle requests", async () => {
  const child = spawn(process.execPath, [path.join(rootDir, "src", "main.ts")], {
    cwd: rootDir,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const lines = [
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "pipe-test", version: "1.0.0" },
      },
    }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "resources/read",
      params: { uri: MONITOR_URI },
    }),
  ];
  child.stdin.write("\uFEFF" + lines.join("\n") + "\n");
  child.stdin.end();

  const exitCode = await new Promise<number | null>((resolve) => {
    child.once("close", (code) => resolve(code));
  });
  assert.equal(exitCode, 0, `stderr: ${stderr}`);

  const responses = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(responses.length, 3);
  assert.equal(responses[0].id, 1);
  assert.equal(responses[0].result.serverInfo.name, "harnesses-orchestrator");
  assert.equal(responses[1].id, 2);
  assert.deepEqual(responses[1].result, {});
  assert.equal(responses[2].id, 3);
  assert.equal(responses[2].result.contents[0].uri, MONITOR_URI);
  assert.equal(responses[2].result.contents[0]._meta.ui.prefersBorder, false);
  const localHtmlPath = path.join(rootDir, "ui", "monitor.html");
  if (fs.existsSync(localHtmlPath)) {
    const localHtml = fs.readFileSync(localHtmlPath, "utf8");
    assert.equal(responses[2].result.contents[0].text, localHtml);
  } else {
    assert.match(responses[2].result.contents[0].text, /<!doctype html>|<html/i);
  }
});

test("attachStdio handles slow tools/call concurrently and serializes stdout writes", async () => {
  const server = new OrchestratorServer({ env: { ...process.env } });
  const job = server.manager.createJob({
    prompt: "stuck job",
    label: null,
    backend: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: "high",
    workdir: null,
    worktree: null,
  });
  job.status = "running";

  const input = new PassThrough();
  const output = new PassThrough();
  const receivedLines: Array<{ at: number; raw: string }> = [];
  let buffer = "";
  let resolveAll: (() => void) | null = null;
  const targetCount = 22;

  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      receivedLines.push({ at: Date.now(), raw: line });
      if (receivedLines.length >= targetCount && resolveAll) {
        resolveAll();
        resolveAll = null;
      }
      index = buffer.indexOf("\n");
    }
  });

  let endCalled = false;
  let resolveEnded: (() => void) | null = null;
  const ended = new Promise<void>((resolve) => {
    resolveEnded = resolve;
  });
  attachStdio(server, input, output, {
    onEnd: () => {
      endCalled = true;
      resolveEnded?.();
    },
  });

  try {
    const slowStarted = Date.now();
    const messages: string[] = [];
    messages.push(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 100,
        method: "tools/call",
        params: {
          name: "worker_wait",
          arguments: { job_ids: [job.job_id], timeout_seconds: 1 },
        },
      }),
    );
    for (let i = 1; i <= 20; i += 1) {
      messages.push(
        JSON.stringify({ jsonrpc: "2.0", id: i, method: "ping" }),
      );
    }
    messages.push(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 200,
        method: "tools/call",
        params: { name: "open_monitor", arguments: {} },
      }),
    );
    input.write("\uFEFF" + messages.join("\n") + "\n");

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`timed out waiting for responses: got ${receivedLines.length}`));
      }, 5000);
      const check = () => {
        if (receivedLines.length >= targetCount) {
          clearTimeout(timer);
          resolve();
        } else {
          setTimeout(check, 10);
        }
      };
      if (receivedLines.length >= targetCount) {
        clearTimeout(timer);
        resolve();
      } else {
        setTimeout(check, 10);
      }
    });

    const parsed = receivedLines.map((entry) => JSON.parse(entry.raw));
    assert.equal(parsed.length, targetCount);
    const ids = new Set(parsed.map((response) => response.id));
    assert.equal(ids.size, targetCount);

    const slowResponse = parsed.find((response) => response.id === 100);
    assert.ok(slowResponse);
    assert.equal(slowResponse.result.structuredContent.timed_out, true);
    assert.ok(Date.now() - slowStarted >= 900);

    const pingEntries = receivedLines.filter((entry) => {
      const response = JSON.parse(entry.raw);
      return typeof response.id === "number" && response.id <= 20;
    });
    const slowEntry = receivedLines.find(
      (entry) => JSON.parse(entry.raw).id === 100,
    );
    assert.ok(slowEntry);
    for (const ping of pingEntries) {
      assert.ok(
        ping.at <= slowEntry.at,
        "ping responses should not wait behind a slow tools/call",
      );
    }

    input.end();
    await ended;
    assert.equal(endCalled, true);
  } finally {
    input.end();
    server.shutdown();
  }
});
