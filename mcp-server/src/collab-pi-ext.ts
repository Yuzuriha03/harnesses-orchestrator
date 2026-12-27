import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { collabTools, connectCollab } from "./collab-mcp.ts";

interface ToolMetadata {
  name: string;
  sourceInfo?: { path?: string; source?: string; extensionPath?: string } | string;
}
type PiTool = string | ToolMetadata;
type Definition = typeof collabTools[number];

export interface PiExtensionApi {
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: Definition["inputSchema"];
    executionMode: "parallel" | "sequential";
    annotations: Definition["annotations"];
    execute(toolCallId: string, params: unknown, signal?: AbortSignal): Promise<{
      content: { type: "text"; text: string }[];
      details: unknown;
    }>;
  }): void;
  getAllTools?(): PiTool[];
  getActiveTools?(): PiTool[];
  on?(event: "session_start" | "session_shutdown", handler: () => Promise<void>): void;
}

function nameOf(tool: PiTool) {
  return typeof tool === "string" ? tool : tool.name;
}

function isLocal(tool: PiTool) {
  if (typeof tool === "string" || tool.sourceInfo === undefined) return true;
  const info = tool.sourceInfo;
  const source = typeof info === "string" ? info : info?.path ?? info?.extensionPath ?? info?.source;
  if (!source) return false;
  try {
    const file = source.startsWith("file:") ? fileURLToPath(source) : source;
    return fs.realpathSync.native(file) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

export default function collabPiExtension(pi: PiExtensionApi) {
  const client = connectCollab("pi-ext", process.env.HARNESS_COLLAB_BOOTSTRAP);
  for (const { name, description, inputSchema, annotations } of collabTools) {
    pi.registerTool({
      name, label: name, description, parameters: inputSchema, annotations,
      executionMode: annotations.readOnlyHint ? "parallel" : "sequential",
      async execute(toolCallId, params, signal) {
        const result = await client.call(toolCallId, name, params, signal);
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      },
    });
  }
  let report = 0;
  pi.on?.("session_start", async () => {
    const all = pi.getAllTools?.();
    const active = pi.getActiveTools?.() ?? all ?? [];
    const missing: string[] = [];
    const shadowed: string[] = [];
    for (const { name } of collabTools) {
      if (!active.some(tool => nameOf(tool) === name) || (all && !all.some(tool => nameOf(tool) === name))) {
        missing.push(name);
      }
      if ([...(all ?? []), ...active].some(tool => nameOf(tool) === name && !isLocal(tool))) {
        shadowed.push(name);
      }
    }
    await client.call(++report, "ready", {
      tools_verified: !missing.length && !shadowed.length, missing, shadowed,
    });
  });
  pi.on?.("session_shutdown", async () => {
    client.close();
  });
}
