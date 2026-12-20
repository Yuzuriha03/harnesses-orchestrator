import { singleLine } from "./util.ts";

const MAX_AGENT_NAME_CHARS = 48;

const UPPERCASE_ACRONYMS = new Set([
  "ai",
  "api",
  "acp",
  "ci",
  "cd",
  "cli",
  "cpu",
  "css",
  "db",
  "dom",
  "dsh",
  "e2e",
  "ffi",
  "gpu",
  "html",
  "http",
  "https",
  "id",
  "ide",
  "io",
  "js",
  "json",
  "jsonl",
  "jwt",
  "lru",
  "mcp",
  "md",
  "os",
  "pr",
  "qa",
  "rpc",
  "sdk",
  "sql",
  "ssh",
  "svg",
  "tls",
  "ts",
  "ui",
  "uri",
  "url",
  "ux",
  "vm",
  "xml",
  "yaml",
]);

function titleizeToken(word: string): string {
  const lower = word.toLowerCase();
  if (UPPERCASE_ACRONYMS.has(lower)) return lower.toUpperCase();
  if (/^[A-Z0-9]{2,}$/.test(word)) return word;
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/**
 * Turn a raw label or role string into a concise Antigravity-style job-title
 * name (e.g. "audit-dispatch-logic" -> "Audit Dispatch Logic").
 */
export function normalizeAgentName(raw: string): string {
  const cleaned = singleLine(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  // Preserve explicit human titles that already contain spaces or non-ASCII text.
  if (/\s/.test(cleaned) || /[^\x20-\x7e]/.test(cleaned)) {
    return cleaned.length > MAX_AGENT_NAME_CHARS
      ? cleaned.slice(0, MAX_AGENT_NAME_CHARS).trim()
      : cleaned;
  }
  // Humanize slug labels like "audit-dispatch-logic" or "fix_auth_bug".
  if (/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/i.test(cleaned)) {
    const words = cleaned.split(/[-_]+/).filter(Boolean).slice(0, 5);
    const titled = words.map(titleizeToken).join(" ");
    return titled.length > MAX_AGENT_NAME_CHARS
      ? titled.slice(0, MAX_AGENT_NAME_CHARS).trim()
      : titled;
  }
  const titled = titleizeToken(cleaned);
  return titled.length > MAX_AGENT_NAME_CHARS
    ? titled.slice(0, MAX_AGENT_NAME_CHARS).trim()
    : titled;
}

/**
 * Derive an Antigravity-style 2-3 word job-title role from prompt + dispatch role.
 */
export function deriveAgentNameFromPrompt(
  prompt: string,
  role?: "execution" | "advisor" | null,
): string {
  const stripped = prompt
    .replace(/^\[Attached Context Files[\s\S]*?\]\s*/i, "")
    .trim();
  const sample = stripped.slice(0, 600).toLowerCase();

  if (role === "advisor") {
    if (/\b(security|vuln|auth|permission|sandbox|redact|secret|audit)\b|安全|审计/.test(sample)) {
      return "Security Auditor";
    }
    if (/\b(arch|design|schema|plan|protocol|rfc|spec)\b|架构|设计/.test(sample)) {
      return "Architecture Advisor";
    }
    if (/\b(perf|latency|memory|benchmark|optimi[sz])\b|性能/.test(sample)) {
      return "Performance Advisor";
    }
    return "Code Reviewer";
  }

  if (/\b(test|spec|jest|vitest|pytest|unit test|integration test|regression|coverage)\b|测试/.test(sample)) {
    return "Test Engineer";
  }
  if (/\b(debug|fix|bug|crash|error|race|deadlock|leak|broken|failing)\b|修复|排查/.test(sample)) {
    return "Bug Debugger";
  }
  if (/\b(refactor|migrat|rename|extract|split|clean ?up|moderniz)\b|重构|迁移/.test(sample)) {
    return "Code Refactorer";
  }
  if (/\b(audit|review|inspect|investigat|analy[sz]|explor|research|trace|understand)\b|分析|调研|审计/.test(sample)) {
    return "Codebase Researcher";
  }
  if (/\b(build|deploy|release|ci|workflow|docker|script|install|package|bundle)\b|构建|部署|脚本/.test(sample)) {
    return "Build Engineer";
  }
  if (/\b(doc|readme|comment|changelog|translat)\b|文档|注释/.test(sample)) {
    return "Docs Writer";
  }
  return "Implementation Worker";
}

/**
 * Assign a unique Antigravity-style subagent role name, appending " 2", " 3"
 * only when a sibling worker already uses the same base title.
 */
export function assignAgentName(options: {
  explicitName?: string | null;
  label?: string | null;
  prompt: string;
  role?: "execution" | "advisor" | null;
  existingNames: Iterable<string>;
}): string {
  const base =
    normalizeAgentName(options.explicitName ?? "") ||
    normalizeAgentName(options.label ?? "") ||
    deriveAgentNameFromPrompt(options.prompt, options.role);

  const taken = new Set<string>();
  for (const name of options.existingNames) {
    const clean = name.trim().toLowerCase();
    if (clean) taken.add(clean);
  }
  if (!taken.has(base.toLowerCase())) {
    return base;
  }
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base} ${suffix}`;
    if (!taken.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `${base} ${Date.now() % 10000}`;
}
