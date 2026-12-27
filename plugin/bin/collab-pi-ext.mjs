// mcp-server/src/collab-pi-ext.ts
import fs2 from "node:fs";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// mcp-server/src/collab-mcp.ts
import fs from "node:fs";
import net from "node:net";
import path2 from "node:path";
import { fileURLToPath } from "node:url";

// mcp-server/src/plan-grants.ts
import path from "node:path";

// mcp-server/src/config.ts
var SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
];
var PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

// mcp-server/src/plan-grants.ts
function normalizeContainmentPath(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// mcp-server/src/types.ts
var COLLAB_TOOL_NAMES = [
  "collab_list_peers",
  "collab_inspect_peer",
  "collab_send_message",
  "collab_read_mailbox",
  "collab_wait_message"
];

// mcp-server/src/collab.ts
var COLLAB_CLAUDE_MCP_TOOLS = COLLAB_TOOL_NAMES.map((name) => "mcp__harnesses_collab__" + name);
var COLLAB_MESSAGE_KINDS = [
  "note",
  "question",
  "answer",
  "handoff",
  "review_finding",
  "blocker",
  "decision"
];

// mcp-server/src/collab-mcp.ts
var text = { type: "string" };
var nonempty = { type: "string", minLength: 1 };
var positive = { type: "integer", minimum: 1 };
var max_chars = { ...positive, maximum: 48e3, default: 16e3 };
var mailbox = {
  from: { oneOf: [nonempty, { type: "array", items: nonempty, minItems: 1, uniqueItems: true }] },
  after_seq: { type: "integer", minimum: 0, default: 0 },
  ack_seqs: { type: "array", items: positive, description: "Acknowledge these sequences before filtering." },
  max_chars
};
function tool(name, description, properties, required = []) {
  const idempotent = name === "collab_list_peers" || name === "collab_inspect_peer";
  return {
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: idempotent,
      openWorldHint: false
    }
  };
}
var collabMcpTools = [
  tool("collab_list_peers", "List group peers, roles, owned paths, workspace isolation and current status.", {
    include_changes: { type: "boolean", default: false, description: "Refresh safe changed-file summaries for all peers before returning." }
  }),
  tool("collab_inspect_peer", "Inspect a peer's workspace. For read, supply a relative file path.", {
    peer: nonempty,
    mode: { type: "string", enum: ["status", "diff", "read"] },
    path: nonempty,
    paths: { type: "array", items: nonempty },
    start_line: positive,
    max_lines: positive,
    cursor: text,
    max_chars
  }, ["peer", "mode"]),
  tool("collab_send_message", "Send a message to a peer, all peers or the coordinator.", {
    to: { ...nonempty, description: "Peer handle, all, or coordinator" },
    kind: { type: "string", enum: COLLAB_MESSAGE_KINDS, default: "note" },
    subject: text,
    body: text,
    client_msg_id: { ...nonempty, description: "Reuse for identical retries." }
  }, ["to", "body"]),
  tool("collab_read_mailbox", "Read messages. Delivered messages replay until acknowledged.", {
    ...mailbox,
    include_acknowledged: { type: "boolean", default: false }
  }),
  tool("collab_wait_message", "Wait for an unacknowledged message from any specified peer.", {
    ...mailbox,
    timeout_seconds: { ...positive, maximum: 240, default: 60 }
  })
];
var collabTools = collabMcpTools.map(({ annotations, ...definition }) => ({
  ...definition,
  annotations: {
    readOnlyHint: annotations.idempotentHint,
    idempotentHint: annotations.idempotentHint,
    openWorldHint: annotations.openWorldHint
  }
}));
function connectCollab(client, bootstrapPath) {
  let bootstrap;
  try {
    if (!bootstrapPath) throw new Error("Missing collaboration bootstrap");
    bootstrap = JSON.parse(fs.readFileSync(bootstrapPath, "utf8"));
  } finally {
    if (bootstrapPath) {
      try {
        fs.unlinkSync(bootstrapPath);
      } catch {
      }
    }
    delete process.env.HARNESS_COLLAB_BOOTSTRAP;
  }
  const socket = net.createConnection(bootstrap.endpoint);
  const pending = /* @__PURE__ */ new Map();
  const send = (frame) => socket.write(JSON.stringify(frame) + "\n");
  let authenticated = false;
  let buffer = "";
  function unrefIfIdle() {
    if (client === "pi-ext" && authenticated && !pending.size && !socket.destroyed) socket.unref();
  }
  const ready = new Promise((resolve, reject) => {
    send({ type: "auth", binding_id: bootstrap.binding_id, token: bootstrap.token, client });
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      const error = new Error("Collaboration connection closed");
      reject(error);
      for (const call2 of pending.values()) call2.reject(error);
      pending.clear();
    });
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (; ; ) {
        const end = buffer.indexOf("\n");
        if (end < 0) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const frame = JSON.parse(line);
          if (!authenticated) {
            if (frame.type !== "auth_ok") throw new Error("Authentication failed");
            authenticated = true;
            unrefIfIdle();
            resolve();
            continue;
          }
          const call2 = pending.get(frame.id);
          if (!call2) continue;
          pending.delete(frame.id);
          if (frame.error) call2.reject(new Error(frame.error));
          else call2.resolve(frame.result);
        } catch {
          socket.destroy();
          return;
        }
      }
    });
  });
  void ready.catch(() => {
  });
  function cancel(id) {
    if (pending.has(id) && !socket.destroyed) send({ type: "cancel", id });
  }
  async function call(id, op, params, signal) {
    await ready;
    signal?.throwIfAborted();
    if (socket.destroyed || pending.has(id)) throw new Error("Disconnected or duplicate request");
    if (client === "pi-ext") socket.ref();
    const abort = () => cancel(id);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        send({ id, op, params });
      });
    } finally {
      signal?.removeEventListener("abort", abort);
      pending.delete(id);
      unrefIfIdle();
    }
  }
  return { ready, call, cancel, close: () => socket.destroy(), socket };
}
async function runCollabMcp(bootstrapPath = process.argv[2] || process.env.HARNESS_COLLAB_BOOTSTRAP) {
  const client = connectCollab("mcp", bootstrapPath);
  await client.ready;
  const requests = /* @__PURE__ */ new Map();
  const write = (id, data) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...data }) + "\n");
  async function handle(line) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      write(null, { error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (request?.jsonrpc !== "2.0" || typeof request.method !== "string") {
      write(null, { error: { code: -32600, message: "Invalid Request" } });
      return;
    }
    const { id, method, params } = request;
    if (method === "notifications/cancelled") {
      requests.get(params?.requestId)?.abort();
      return;
    }
    if (id === void 0) return;
    switch (method) {
      case "initialize":
        write(id, { result: {
          protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "harnesses_collab", version: "1.0.0" }
        } });
        return;
      case "ping":
        write(id, { result: {} });
        return;
      case "tools/list":
        write(id, { result: { tools: collabMcpTools } });
        return;
      case "tools/call": {
        if (!COLLAB_TOOL_NAMES.includes(params?.name) || requests.has(id)) {
          write(id, { error: { code: -32602, message: "Unknown tool or duplicate request" } });
          return;
        }
        const controller = new AbortController();
        requests.set(id, controller);
        try {
          const result = await client.call(id, params.name, params.arguments ?? {}, controller.signal);
          write(id, { result: { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result } });
        } catch (error) {
          if (controller.signal.aborted) write(id, { error: { code: -32800, message: "Cancelled" } });
          else write(id, { result: { isError: true, content: [{ type: "text", text: String(error) }] } });
        } finally {
          requests.delete(id);
        }
        return;
      }
      default:
        write(id, { error: { code: -32601, message: "Method not found" } });
    }
  }
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) if (line.trim()) void handle(line);
  });
  process.stdin.once("end", client.close);
  client.socket.once("close", () => process.stdin.pause());
}
function realpathOrResolve(filename) {
  try {
    return fs.realpathSync(filename);
  } catch {
    return path2.resolve(filename);
  }
}
if (process.argv[1] && /collab-mcp\.(ts|mjs|js)$/i.test(process.argv[1]) && normalizeContainmentPath(realpathOrResolve(process.argv[1])) === normalizeContainmentPath(realpathOrResolve(fileURLToPath(import.meta.url)))) {
  runCollabMcp().catch(() => {
    process.stderr.write("Collaboration MCP startup failed\n");
    process.exitCode = 1;
  });
}

// mcp-server/src/collab-pi-ext.ts
function nameOf(tool2) {
  return typeof tool2 === "string" ? tool2 : tool2.name;
}
function isLocal(tool2) {
  if (typeof tool2 === "string" || tool2.sourceInfo === void 0) return true;
  const info = tool2.sourceInfo;
  const source = typeof info === "string" ? info : info?.path ?? info?.extensionPath ?? info?.source;
  if (!source) return false;
  try {
    const file = source.startsWith("file:") ? fileURLToPath2(source) : source;
    return fs2.realpathSync.native(file) === fs2.realpathSync.native(fileURLToPath2(import.meta.url));
  } catch {
    return false;
  }
}
function collabPiExtension(pi) {
  const client = connectCollab("pi-ext", process.env.HARNESS_COLLAB_BOOTSTRAP);
  for (const { name, description, inputSchema, annotations } of collabTools) {
    pi.registerTool({
      name,
      label: name,
      description,
      parameters: inputSchema,
      annotations,
      executionMode: annotations.readOnlyHint ? "parallel" : "sequential",
      async execute(toolCallId, params, signal) {
        const result = await client.call(toolCallId, name, params, signal);
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
    });
  }
  let report = 0;
  pi.on?.("session_start", async () => {
    const all = pi.getAllTools?.();
    const active = pi.getActiveTools?.() ?? all ?? [];
    const missing = [];
    const shadowed = [];
    for (const { name } of collabTools) {
      if (!active.some((tool2) => nameOf(tool2) === name) || all && !all.some((tool2) => nameOf(tool2) === name)) {
        missing.push(name);
      }
      if ([...all ?? [], ...active].some((tool2) => nameOf(tool2) === name && !isLocal(tool2))) {
        shadowed.push(name);
      }
    }
    await client.call(++report, "ready", {
      tools_verified: !missing.length && !shadowed.length,
      missing,
      shadowed
    });
  });
  pi.on?.("session_shutdown", async () => {
    client.close();
  });
}
export {
  collabPiExtension as default
};
