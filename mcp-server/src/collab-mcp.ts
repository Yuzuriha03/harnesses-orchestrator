import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeContainmentPath } from "./plan-grants.ts";
import { COLLAB_MESSAGE_KINDS, COLLAB_TOOL_NAMES } from "./collab.ts";

const text = { type: "string" };
const nonempty = { type: "string", minLength: 1 };
const positive = { type: "integer", minimum: 1 };
const max_chars = { ...positive, maximum: 48000, default: 16000 };
const mailbox = {
  from: { oneOf: [nonempty, { type: "array", items: nonempty, minItems: 1, uniqueItems: true }] },
  after_seq: { type: "integer", minimum: 0, default: 0 },
  ack_seqs: { type: "array", items: positive, description: "Acknowledge these sequences before filtering." },
  max_chars,
};

function tool(name: typeof COLLAB_TOOL_NAMES[number], description: string,
  properties: Record<string, unknown>, required: string[] = []) {
  const idempotent = name === "collab_list_peers" || name === "collab_inspect_peer";
  return {
    name, description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: idempotent,
      openWorldHint: false,
    },
  };
}

export const collabMcpTools = [
  tool("collab_list_peers", "List group peers, roles, owned paths, workspace isolation and current status.", {
    include_changes: { type: "boolean", default: false, description: "Refresh safe changed-file summaries for all peers before returning." },
  }),
  tool("collab_inspect_peer", "Inspect a peer's workspace. For read, supply a relative file path.", {
    peer: nonempty, mode: { type: "string", enum: ["status", "diff", "read"] },
    path: nonempty, paths: { type: "array", items: nonempty },
    start_line: positive, max_lines: positive, cursor: text, max_chars,
  }, ["peer", "mode"]),
  tool("collab_send_message", "Send a message to a peer, all peers or the coordinator.", {
    to: { ...nonempty, description: "Peer handle, all, or coordinator" },
    kind: { type: "string", enum: COLLAB_MESSAGE_KINDS, default: "note" },
    subject: text, body: text, client_msg_id: { ...nonempty, description: "Reuse for identical retries." },
  }, ["to", "body"]),
  tool("collab_read_mailbox", "Read messages. Delivered messages replay until acknowledged.", {
    ...mailbox, include_acknowledged: { type: "boolean", default: false },
  }),
  tool("collab_wait_message", "Wait for an unacknowledged message from any specified peer.", {
    ...mailbox, timeout_seconds: { ...positive, maximum: 240, default: 60 },
  }),
];

// Pi uses readOnlyHint for parallel scheduling. Keep mailbox operations
// sequential there, even though they are read-only for the workspace.
export const collabTools = collabMcpTools.map(({ annotations, ...definition }) => ({
  ...definition,
  annotations: {
    readOnlyHint: annotations.idempotentHint,
    idempotentHint: annotations.idempotentHint,
    openWorldHint: annotations.openWorldHint,
  },
}));

type Id = string | number;
interface Pending {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

export function connectCollab(client: "mcp" | "pi-ext", bootstrapPath?: string) {
  let bootstrap: { endpoint: string; binding_id: string; token: string };
  try {
    if (!bootstrapPath) throw new Error("Missing collaboration bootstrap");
    bootstrap = JSON.parse(fs.readFileSync(bootstrapPath, "utf8"));
  } finally {
    if (bootstrapPath) {
      try { fs.unlinkSync(bootstrapPath); } catch {}
    }
    delete process.env.HARNESS_COLLAB_BOOTSTRAP;
  }
  const socket = net.createConnection(bootstrap.endpoint);
  const pending = new Map<Id, Pending>();
  const send = (frame: object) => socket.write(JSON.stringify(frame) + "\n");
  let authenticated = false;
  let buffer = "";
  function unrefIfIdle() {
    if (client === "pi-ext" && authenticated && !pending.size && !socket.destroyed) socket.unref();
  }
  const ready = new Promise<void>((resolve, reject) => {
    // net.Socket queues the handshake until the connection is established.
    send({ type: "auth", binding_id: bootstrap.binding_id, token: bootstrap.token, client });
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      const error = new Error("Collaboration connection closed");
      reject(error);
      for (const call of pending.values()) call.reject(error);
      pending.clear();
    });
    socket.setEncoding("utf8");
    socket.on("data", chunk => {
      buffer += chunk;
      for (;;) {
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
          const call = pending.get(frame.id);
          if (!call) continue;
          pending.delete(frame.id);
          if (frame.error) call.reject(new Error(frame.error));
          else call.resolve(frame.result);
        } catch {
          socket.destroy();
          return;
        }
      }
    });
  });
  // Pi may receive session_start after a failed connection.
  void ready.catch(() => {});
  function cancel(id: Id) {
    if (pending.has(id) && !socket.destroyed) send({ type: "cancel", id });
  }
  async function call(id: Id, op: string, params: unknown, signal?: AbortSignal) {
    await ready;
    signal?.throwIfAborted();
    if (socket.destroyed || pending.has(id)) throw new Error("Disconnected or duplicate request");
    if (client === "pi-ext") socket.ref();
    const abort = () => cancel(id);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await new Promise<unknown>((resolve, reject) => {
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

export async function runCollabMcp(bootstrapPath = process.argv[2] || process.env.HARNESS_COLLAB_BOOTSTRAP) {
  const client = connectCollab("mcp", bootstrapPath);
  await client.ready;
  const requests = new Map<Id, AbortController>();
  const write = (id: Id | null, data: object) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...data }) + "\n");

  async function handle(line: string) {
    let request;
    try { request = JSON.parse(line); } catch {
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
    if (id === undefined) return;
    switch (method) {
      case "initialize":
        write(id, { result: {
          protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} }, serverInfo: { name: "harnesses_collab", version: "1.0.0" },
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
  process.stdin.on("data", chunk => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) if (line.trim()) void handle(line);
  });
  process.stdin.once("end", client.close);
  client.socket.once("close", () => process.stdin.pause());
}

function realpathOrResolve(filename: string): string {
  try {
    return fs.realpathSync(filename);
  } catch {
    return path.resolve(filename);
  }
}

if (process.argv[1] && /collab-mcp\.(ts|mjs|js)$/i.test(process.argv[1]) &&
    normalizeContainmentPath(realpathOrResolve(process.argv[1])) ===
      normalizeContainmentPath(realpathOrResolve(fileURLToPath(import.meta.url)))) {
  runCollabMcp().catch(() => {
    process.stderr.write("Collaboration MCP startup failed\n");
    process.exitCode = 1;
  });
}
