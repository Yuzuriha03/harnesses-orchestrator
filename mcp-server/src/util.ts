export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars);
}

export function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function previewText(text: string, maxChars: number): string {
  const line = singleLine(text);
  if (line.length <= maxChars) return line;
  return `${line.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function formatJsonText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

const TOOL_ARG_PRIORITY_KEYS = [
  "toolSummary",
  "toolAction",
  "description",
  "summary",
  "title",
  "path",
  "file_path",
  "filePath",
  "Path",
  "command",
  "CommandLine",
  "cmd",
  "pattern",
  "query",
  "glob",
  "offset",
  "limit",
  "StartLine",
  "EndLine",
  "timeout",
];

export function formatToolArgs(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const ordered: Record<string, unknown> = {};
    for (const key of TOOL_ARG_PRIORITY_KEYS) {
      if (Object.prototype.hasOwnProperty.call(record, key)) {
        ordered[key] = record[key];
      }
    }
    for (const key of Object.keys(record)) {
      if (!Object.prototype.hasOwnProperty.call(ordered, key)) {
        ordered[key] = record[key];
      }
    }
    try {
      return JSON.stringify(ordered, null, 2);
    } catch {
      return String(value);
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function contentToText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const record = part as Record<string, unknown>;
          if (typeof record.text === "string") return record.text;
          if (typeof record.content === "string") return record.content;
          if (typeof record.output === "string") return record.output;
        }
        return "";
      })
      .filter((part) => part.trim().length > 0)
      .join("\n");
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.text === "string") return record.text;
    if (typeof record.content === "string") return record.content;
    if (record.content !== undefined) {
      const nested = contentToText(record.content);
      if (nested.trim()) return nested;
    }
    if (typeof record.output === "string") return record.output;
    if (record.output !== undefined) {
      const nested = contentToText(record.output);
      if (nested.trim()) return nested;
    }
  }
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function extractErrorDetail(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.message === "string" && record.message.trim()) {
      return record.message.trim();
    }
    if (typeof record.error === "string" && record.error.trim()) {
      return record.error.trim();
    }
    if (record.error !== undefined) {
      const nested = extractErrorDetail(record.error);
      if (nested) return nested;
    }
    if (typeof record.detail === "string" && record.detail.trim()) {
      return record.detail.trim();
    }
    if (typeof record.reason === "string" && record.reason.trim()) {
      return record.reason.trim();
    }
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}
