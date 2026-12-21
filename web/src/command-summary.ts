export interface CommandSummaryResult {
  category: 'command' | 'search' | 'read' | 'other';
  verb: string;
  summaryText?: string;
  fileName?: string;
  filePath?: string;
  lineRange?: string;
  livePhrase: string;
}

interface ClauseResult {
  kind: 'read' | 'search' | 'list' | 'command';
  phrase: string;
  fileName?: string;
  filePath?: string;
  lineRange?: string;
  files?: string[];
  tag?: string;
}

const PROPER_NOUN_TERMS = new Set([
  'TypeScript',
  'JavaScript',
  'Python',
  'Rust',
  'GitHub',
  'PowerShell',
  'Node',
  'Docker',
  'Flutter',
  'Dart',
  'Kotlin',
  'Android',
  'Windows',
  'Linux',
  'Cargo',
  'Gradle',
  'React',
  'Vite',
  'OpenCode',
  'Claude',
  'Codex',
  'Gemini',
  'DeepSeek',
  'Antigravity',
]);

const CODE_EXT_RE =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|rs|go|java|kt|kts|dart|gradle|c|cc|cpp|h|hpp|cs|rb|php|swift|scala|sql|sh|bash|zsh|ps1|psm1|html|htm|css|scss|less|json|jsonc|yaml|yml|toml|xml|md|mdx|txt|cfg|ini|env|lock)$/i;

const SEARCH_VALUE_FLAGS = new Set([
  '-A',
  '-B',
  '-C',
  '-m',
  '-g',
  '-t',
  '-T',
  '-f',
  '-d',
  '-M',
  '-j',
  '--glob',
  '--iglob',
  '--type',
  '--type-not',
  '--exclude',
  '--exclude-dir',
  '--include',
  '--max-count',
  '--context',
  '--after-context',
  '--before-context',
  '--file',
  '--max-depth',
  '--threads',
  '--sort',
  '--sortr',
  '--color',
  '--encoding',
]);

const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);

const READ_WRITE_CMDLET_RE = /\b(?:Set-Content|Out-File|Add-Content|Clear-Content|Tee-Object)\b/i;

function oneLine(text: string, max = 72): string {
  const s = text.replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1)).trimEnd().replace(/…+$/, '')}…`;
}

function liveText(prefix: string, body: string, max: number): string {
  const clipped = oneLine(body, max).replace(/…+$/, '');
  return `${prefix} ${clipped}…`;
}

function baseName(filePath: string): string {
  const cleaned = filePath
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/[\\/:]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned || filePath;
}

function lowercaseLeadIfSafe(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return trimmed;
  if (!/^[A-Z][a-z]/.test(trimmed)) return trimmed;
  const firstWord = trimmed.match(/^[A-Za-z]+/)?.[0] || '';
  if (PROPER_NOUN_TERMS.has(firstWord)) return trimmed;
  return trimmed.charAt(0).toLowerCase() + trimmed.slice(1);
}

function formatExplicitSummary(raw: string): string {
  let s = raw.replace(/\s+/g, ' ').trim().replace(/\.+$/, '').trim();
  s = s.replace(/^run(?:ning)?\s+/i, '').trim();
  if (!s) return 'command';
  s = lowercaseLeadIfSafe(s);
  return oneLine(s, 72);
}

function peelQuotes(raw: string): string {
  const s = raw.trim();
  if (!s || (s[0] !== '"' && s[0] !== "'")) return s;

  let out = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else out += ch;
      continue;
    }
    if (quote === '"') {
      if ((ch === '\\' || ch === '`') && i + 1 < s.length) {
        const next = s[i + 1];
        if (ch === '\\' && (next === '"' || next === '\\' || next === '$' || next === '`')) {
          out += next;
          i += 1;
          continue;
        }
        if (ch === '`' && next === '"') {
          out += '"';
          i += 1;
          continue;
        }
      }
      if (ch === '"') quote = null;
      else out += ch;
      continue;
    }
    // Unquoted between adjacent quoted segments (POSIX word concatenation)
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      // Unexpected unquoted whitespace before end of string: fall back to original
      return s;
    }
    if (ch === '\\' && i + 1 < s.length) {
      out += s[i + 1];
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function hasBalancedOuterParens(s: string): boolean {
  if (!s.startsWith('(') || !s.endsWith(')')) return false;
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < s.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0 && i < s.length - 1) return false;
    }
  }
  return depth === 0;
}

export function unwrapShellCommand(raw: string): string {
  let s = raw.trim();
  for (let i = 0; i < 4; i += 1) {
    const prev = s;

    // PowerShell wrapper (supports flags and value-taking options like -ExecutionPolicy Bypass before -Command)
    const psMatch = s.match(
      /^(?:"[^"]*(?:pwsh|powershell)(?:\.exe)?"|'[^']*(?:pwsh|powershell)(?:\.exe)?'|(?:pwsh|powershell)(?:\.exe)?)\s+(?:(?:-(?:ExecutionPolicy|ep|WindowStyle|InputFormat|OutputFormat|WorkingDirectory|ConfigurationName|CustomPipeName|SettingsFile)\s+(?:"[^"]*"|'[^']*'|\S+)|-[A-Za-z]+)\s+)*-(?:Command|c)\s+([\s\S]+)$/i,
    );
    if (psMatch?.[1]) {
      s = peelQuotes(psMatch[1]).trim();
      continue;
    }

    // POSIX shell wrapper
    const shMatch = s.match(
      /^(?:(?:\/[\w/.-]+\/)?(?:bash|sh|zsh|dash)(?:\.exe)?)\s+(?:-[a-zA-Z]*c|--command)\s+([\s\S]+)$/i,
    );
    if (shMatch?.[1]) {
      s = peelQuotes(shMatch[1]).trim();
      continue;
    }

    // cmd.exe /c wrapper (supports leading flags such as /d /s /q /u /a /e:on /v:on before /c or /k)
    const cmdMatch = s.match(
      /^(?:"[^"]*cmd(?:\.exe)?"|cmd(?:\.exe)?)\s+(?:\/(?:[dDsSqQaAuU]|[eEvV]:(?:on|off))\s+)*\/[cCkK]\s+([\s\S]+)$/,
    );
    if (cmdMatch?.[1]) {
      s = peelQuotes(cmdMatch[1]).trim();
      continue;
    }

    // Outer balanced subshell parens
    if (hasBalancedOuterParens(s)) {
      s = s.slice(1, -1).trim();
      continue;
    }

    // Leading directory-change prefix
    const cdMatch = s.match(
      /^(?:cd|Set-Location|sl|pushd)\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*([\s\S]+)$/i,
    );
    if (cdMatch?.[1]) {
      s = cdMatch[1].trim();
      continue;
    }

    if (s === prev) break;
  }
  return s;
}

function stripBenignTail(cmd: string): string {
  let s = cmd.trim();
  let prev = '';
  while (s !== prev) {
    prev = s;
    s = s
      .replace(/\s+2>&1\s*\|\s*(?:tail|head)\s+(?:-n\s*)?-?\d+\s*$/i, '')
      .replace(/\s*\|\s*(?:tail|head)\s+(?:-n\s*)?-?\d+\s*$/i, '')
      .replace(/\s*\|\s*Out-String\s*$/i, '')
      .replace(/\s+2>&1\s*$/, '')
      .replace(/\s+2>\/dev\/null\s*$/, '')
      .replace(/\s*\|\|\s*true\s*$/, '')
      .replace(/\s*;\s*true\s*$/, '')
      .trim();
  }
  return s;
}

export function cleanCommandForDisplay(cmd: string): string {
  const unwrapped = stripBenignTail(unwrapShellCommand(cmd));
  return oneLine(unwrapped || cmd, 64);
}

function tokenizeArgs(input: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let started = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < input.length) {
        const next = input[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          cur += next;
          i += 1;
          continue;
        }
      }
      if (ch === quote) {
        // Handle PowerShell/bash concatenated quote escapes like '"'
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(cur);
        cur = '';
        started = false;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < input.length && !/^[A-Za-z0-9._-]/.test(input[i + 1])) {
      cur += input[i + 1];
      i += 1;
      started = true;
      continue;
    }
    cur += ch;
    started = true;
  }
  if (started) tokens.push(cur);
  return tokens;
}

function formatFileSuffix(files: string[]): string {
  const unique = Array.from(new Set(files.filter(Boolean).map((f) => baseName(f))));
  if (unique.length === 0) return '';
  if (unique.length === 1) return unique[0];
  const rest = unique.length - 1;
  return `${unique[0]} (+${rest} ${rest === 1 ? 'file' : 'files'})`;
}

function formatPatternPreview(pat: string, max = 28): string {
  const cleaned = pat
    .replace(/\s+/g, ' ')
    .replace(/\\\|/g, '|')
    .trim();
  if (!cleaned) return '';
  return oneLine(cleaned, max);
}

function stripRedirections(clause: string): string {
  return clause
    .replace(/\s+\d*>\s*(?:\/dev\/null|\$null|&\d+)\b/gi, '')
    .trim();
}

function extractTargetLabel(paths: string[]): string {
  const useful = paths
    .map((p) => p.trim().replace(/^['"]|['"]$/g, ''))
    .filter((p) => p && p !== '.' && p !== './' && p !== '*');
  if (useful.length === 0) return '';
  const unique = Array.from(new Set(useful.map((p) => baseName(p))));
  if (unique.length === 1) return unique[0];
  return `${unique[0]} (+${unique.length - 1})`;
}

function splitTopLevelClauses(input: string): string[] {
  const clauses: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let parenDepth = 0;
  let braceDepth = 0;
  let inHeredocEnd: string | null = null;

  const push = () => {
    const trimmed = cur.trim();
    if (trimmed) clauses.push(trimmed);
    cur = '';
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1] || '';

    if (inHeredocEnd !== null) {
      cur += ch;
      if (ch === '\n') {
        const rest = input.slice(i + 1);
        const endLine = rest.match(/^([^\r\n]*)/)?.[1] || '';
        if (endLine.trim() === inHeredocEnd) {
          cur += endLine;
          i += endLine.length;
          inHeredocEnd = null;
        }
      }
      continue;
    }

    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        cur += input[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }

    if (ch === '<' && next === '<' && input[i + 2] !== '<') {
      const rest = input.slice(i + 2);
      const hm = rest.match(/^-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/);
      if (hm?.[1]) {
        inHeredocEnd = hm[1];
      }
      cur += ch;
      continue;
    }

    if (ch === '(') {
      parenDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      cur += ch;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      cur += ch;
      continue;
    }

    if (parenDepth === 0 && braceDepth === 0) {
      if (ch === '&' && next === '&') {
        push();
        i += 1;
        continue;
      }
      if (ch === ';' || ch === '\n') {
        push();
        continue;
      }
    }

    cur += ch;
  }

  push();
  return clauses;
}

function splitTopLevelPipes(input: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let parenDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1] || '';

    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        cur += input[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      cur += ch;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      cur += ch;
      continue;
    }

    if (parenDepth === 0 && braceDepth === 0 && ch === '|' && next !== '|' && input[i - 1] !== '|') {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
      continue;
    }

    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function stripFallbackEcho(clause: string): string {
  // Handle `cmd1 || echo "..."` or `cmd1 || true`
  let quote: string | null = null;
  let parenDepth = 0;
  for (let i = 0; i < clause.length - 1; i += 1) {
    const ch = clause[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < clause.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (parenDepth === 0 && ch === '|' && clause[i + 1] === '|') {
      const right = clause.slice(i + 2).trim();
      if (/^(?:echo|Write-Output|printf|true|:)\b/i.test(right)) {
        return clause.slice(0, i).trim();
      }
    }
  }
  return clause;
}

function extractInlineScriptComment(body: string, prefix: '#' | '//'): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (prefix === '#' && line.startsWith('#!')) continue;
    if (line.startsWith(prefix)) {
      const comment = line
        .slice(prefix.length)
        .replace(/^\s+/, '')
        .replace(/\.+$/, '')
        .trim();
      if (
        comment.length >= 4 &&
        comment.length <= 96 &&
        /[A-Za-z\u4e00-\u9fff]/.test(comment) &&
        !/^[-=*#]+$/.test(comment)
      ) {
        return lowercaseLeadIfSafe(oneLine(comment, 64));
      }
      continue;
    }
    break;
  }
  return '';
}

function extractReferencedPathsFromScript(body: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const addPath = (p: string) => {
    const cleaned = p.trim().replace(/[.,;:]+$/, '');
    if (!cleaned || !CODE_EXT_RE.test(cleaned)) return;
    const base = baseName(cleaned);
    if (!base || seen.has(base)) return;
    seen.add(base);
    found.push(cleaned);
  };

  for (const m of body.matchAll(/(?:Path|open|readFileSync|writeFileSync)\s*\(\s*['"]([^'"]+)['"]/g)) {
    addPath(m[1]);
  }
  if (found.length === 0) {
    for (const m of body.matchAll(/['"]([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]{1,8})['"]/g)) {
      addPath(m[1]);
    }
  }
  return found;
}

function trySummarizeInlineScript(cmd: string): ClauseResult | null {
  const pyHeredoc = cmd.match(
    /^(?:python3?|py)(?:\.exe)?\s+(?:-\s*)?<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*(?:[\r\n]+|\\n)([\s\S]*)$/i,
  );
  if (pyHeredoc) {
    const endMarker = pyHeredoc[1];
    let body = pyHeredoc[2];
    const endIdx = body.search(new RegExp(`(?:^|\\r?\\n)${endMarker}\\s*$`));
    if (endIdx >= 0) body = body.slice(0, endIdx);
    const comment = extractInlineScriptComment(body, '#');
    if (comment) {
      return { kind: 'command', phrase: comment };
    }
    const files = extractReferencedPathsFromScript(body);
    if (files.length > 0) {
      return { kind: 'command', phrase: `Python script on ${formatFileSuffix(files)}` };
    }
    return { kind: 'command', phrase: 'Python script' };
  }

  const pyDashC = cmd.match(/^(?:python3?|py)(?:\.exe)?\s+-c\s+([\s\S]+)$/i);
  if (pyDashC) {
    const body = peelQuotes(pyDashC[1]);
    const comment = extractInlineScriptComment(body, '#');
    if (comment) {
      return { kind: 'command', phrase: comment };
    }
    const files = extractReferencedPathsFromScript(body);
    if (files.length > 0) {
      return { kind: 'command', phrase: `Python script on ${formatFileSuffix(files)}` };
    }
    return { kind: 'command', phrase: 'Python script' };
  }

  const nodeEval = cmd.match(/^node(?:\.exe)?\s+(?:--input-type=\S+\s+)?(?:-e|--eval)\s+([\s\S]+)$/i);
  if (nodeEval) {
    const body = peelQuotes(nodeEval[1]);
    const comment = extractInlineScriptComment(body, '//');
    if (comment) {
      return { kind: 'command', phrase: comment };
    }
    const files = extractReferencedPathsFromScript(body);
    if (files.length > 0) {
      return { kind: 'command', phrase: `Node.js script on ${formatFileSuffix(files)}` };
    }
    return { kind: 'command', phrase: 'Node.js script' };
  }

  return null;
}

function trySummarizePowerShellReadScript(cmd: string): ClauseResult | null {
  if (!/\b(?:Get-Content|gc)\b/i.test(cmd)) return null;
  if (READ_WRITE_CMDLET_RE.test(cmd)) return null;
  // Avoid false-matching pipelines that redirect to a file with `> out.txt`
  if (/(?:^|[^2-])>\s*(?!\$null\b)[^\s=]/i.test(cmd)) return null;

  const hasVarBinding = /^\s*\$[A-Za-z_]\w*\s*=/.test(cmd);
  const clauses = splitTopLevelClauses(cmd);
  // If there's no variable binding and multiple distinct commands (e.g. `Get-Content Cargo.toml | Select-Object -First 160; Select-String ...`),
  // let the normal multi-clause splitter handle each clause cleanly.
  if (!hasVarBinding && clauses.length > 1) return null;

  // Multi-file array pattern: `$files=@('a.ts','b.ts',...)`
  const arrMatch = cmd.match(/\$[A-Za-z_]\w*\s*=\s*@\(([\s\S]*?)\)/);
  if (arrMatch?.[1]) {
    const items = Array.from(arrMatch[1].matchAll(/['"]([^'"]+)['"]/g)).map((m) => m[1]);
    if (items.length > 0) {
      const first = items[0];
      const others = items.length - 1;
      return {
        kind: 'read',
        phrase: formatFileSuffix(items),
        fileName: baseName(first),
        filePath: first,
        lineRange: others > 0 ? `(+${others} ${others === 1 ? 'file' : 'files'})` : undefined,
      };
    }
  }

  // Resolve file path from Get-Content arg or `$var='path'`
  let filePath = '';
  const varDefMatch = cmd.match(
    /\$[A-Za-z_]\w*\s*=\s*(?:'([^']+)'|"([^"]+)")/,
  );
  const gcMatch = cmd.match(
    /\b(?:Get-Content|gc)\b(?:\s+-(?:LiteralPath|Path))?\s+(?:'([^']+)'|"([^"]+)"|([^\s|;)]+))/i,
  );
  const gcArg = gcMatch ? (gcMatch[1] || gcMatch[2] || gcMatch[3] || '').trim() : '';
  const isLikelyPath = (val: string) =>
    Boolean(val) &&
    !val.startsWith('$') &&
    !val.startsWith('-') &&
    /[A-Za-z0-9\u4e00-\u9fff]/.test(val);
  if (isLikelyPath(gcArg)) {
    filePath = gcArg;
  } else if (varDefMatch) {
    const candidate = (varDefMatch[1] || varDefMatch[2] || '').trim();
    if (isLikelyPath(candidate)) {
      filePath = candidate;
    }
  }

  if (!filePath) return null;

  // Extract line range
  let lineRange: string | undefined;
  const ifRange = cmd.match(/-ge\s+(\d+)\s+-and\s+\S+\s+-le\s+(\d+)/i);
  const forRange = cmd.match(/for\s*\(\s*\$\w+\s*=\s*(\d+)\s*;\s*\$\w+\s*-le\s*(\d+)/i);
  const skipFirst = cmd.match(/Select-Object\b[^|;]*-Skip\s+(\d+)[^|;]*-First\s+(\d+)/i);
  const firstOnly = cmd.match(/(?:Select-Object\b[^|;]*-First|-TotalCount|-Head)\s+(\d+)/i);

  if (ifRange) {
    lineRange = `#L${ifRange[1]}-${ifRange[2]}`;
  } else if (forRange) {
    lineRange = `#L${forRange[1]}-${forRange[2]}`;
  } else if (skipFirst) {
    const start = Number(skipFirst[1]) + 1;
    const end = Number(skipFirst[1]) + Number(skipFirst[2]);
    lineRange = `#L${start}-${end}`;
  } else if (firstOnly) {
    lineRange = `#L1-${firstOnly[1]}`;
  }

  return {
    kind: 'read',
    phrase: lineRange ? `${baseName(filePath)} ${lineRange}` : baseName(filePath),
    fileName: baseName(filePath),
    filePath,
    lineRange,
  };
}

function isIgnorableClause(clause: string): boolean {
  const c = stripRedirections(clause).trim();
  if (!c) return true;
  if (c.startsWith('#')) return true;
  if (/^(?:cd|Set-Location|sl|pushd|popd)\b/i.test(c)) return true;
  if (/^(?:command\s+-v|which|true|:)\b/i.test(c)) return true;
  if (/^(?:echo|Write-Output)\b/i.test(c)) return true;
  return false;
}

function isVersionProbeClause(clause: string): boolean {
  const c = stripRedirections(clause).trim();
  return /^(?:node|npm|pnpm|yarn|python3?|py|rustc|cargo|git|go|flutter|dart|java|pwsh)\s+(?:--version|-v|-V)\s*$/i.test(c);
}

function parseSedLineRange(expr: string): string | undefined {
  const m = expr.match(/^(\d+)(?:,(\d+))?p$/);
  if (!m) return undefined;
  return m[2] ? `#L${m[1]}-${m[2]}` : `#L${m[1]}`;
}

function classifySearchClause(tokens: string[], startIndex: number): ClauseResult {
  let pattern = '';
  const targets: string[] = [];

  for (let i = startIndex; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '--') {
      targets.push(...tokens.slice(i + 1));
      break;
    }
    if (tok === '-e' || tok === '--regexp') {
      if (i + 1 < tokens.length) {
        if (!pattern) pattern = tokens[i + 1];
        i += 1;
      }
      continue;
    }
    if (tok.startsWith('--regexp=')) {
      if (!pattern) pattern = tok.slice('--regexp='.length);
      continue;
    }
    if (SEARCH_VALUE_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (
      tok.startsWith('--glob=') ||
      tok.startsWith('--iglob=') ||
      tok.startsWith('--type=') ||
      tok.startsWith('--type-not=') ||
      tok.startsWith('--exclude=') ||
      tok.startsWith('--exclude-dir=') ||
      tok.startsWith('--include=') ||
      tok.startsWith('--max-count=') ||
      tok.startsWith('--context=') ||
      tok.startsWith('--max-depth=')
    ) {
      continue;
    }
    if (/^-[A-Za-z0-9]+$/.test(tok)) {
      // Handle attached numeric value flags like -A2, -B3, -C1, -m10
      if (/^-[A-Za-z]*[ABCm]\d+$/.test(tok)) continue;
      // Handle clustered short flags whose trailing option takes a separate value (e.g. -nC 3, -inA 2, -g '*.ts')
      const lastFlag = `-${tok[tok.length - 1]}`;
      if (SEARCH_VALUE_FLAGS.has(lastFlag)) {
        i += 1;
      }
      continue;
    }
    if (!pattern) pattern = tok;
    else targets.push(tok);
  }

  const patPreview = formatPatternPreview(pattern);
  const targetLabel = extractTargetLabel(targets);
  if (patPreview && targetLabel) {
    return { kind: 'search', phrase: `"${patPreview}" in ${targetLabel}` };
  }
  if (patPreview) {
    return { kind: 'search', phrase: `"${patPreview}"` };
  }
  if (targetLabel) {
    return { kind: 'search', phrase: `in ${targetLabel}` };
  }
  return { kind: 'search', phrase: 'files' };
}

function classifySelectString(tokens: string[]): ClauseResult {
  let pattern = '';
  const paths: string[] = [];

  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const lower = tok.toLowerCase();
    if (lower === '-pattern' && i + 1 < tokens.length) {
      pattern = tokens[i + 1];
      i += 1;
      continue;
    }
    if ((lower === '-path' || lower === '-literalpath') && i + 1 < tokens.length) {
      const rawPaths = tokens[i + 1].split(',').map((p) => p.trim()).filter(Boolean);
      paths.push(...rawPaths);
      i += 1;
      continue;
    }
    if (
      (lower === '-context' ||
        lower === '-encoding' ||
        lower === '-include' ||
        lower === '-exclude' ||
        lower === '-culture' ||
        lower === '-inputobject') &&
      i + 1 < tokens.length
    ) {
      i += 1;
      continue;
    }
    if (lower.startsWith('-')) continue;
    if (!pattern) pattern = tok;
    else paths.push(tok);
  }

  const patPreview = formatPatternPreview(pattern);
  const targetLabel = extractTargetLabel(paths);
  if (patPreview && targetLabel) {
    return { kind: 'search', phrase: `"${patPreview}" in ${targetLabel}` };
  }
  if (patPreview) {
    return { kind: 'search', phrase: `"${patPreview}"` };
  }
  if (targetLabel) {
    return { kind: 'search', phrase: `in ${targetLabel}` };
  }
  return { kind: 'search', phrase: 'files' };
}

function classifyGitClause(tokens: string[]): ClauseResult {
  let idx = 1;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (GIT_VALUE_FLAGS.has(tok)) {
      idx += 2;
      continue;
    }
    if (tok.startsWith('-')) {
      idx += 1;
      continue;
    }
    break;
  }

  const sub = (tokens[idx] || '').toLowerCase();
  const rest = tokens.slice(idx + 1);

  if (!sub) return { kind: 'command', phrase: 'git' };

  if (sub === 'grep') {
    return classifySearchClause(tokens, idx + 1);
  }
  if (sub === 'status') {
    return { kind: 'command', phrase: 'git status check', tag: 'git-status' };
  }
  if (sub === 'diff') {
    const isCheck = rest.includes('--check');
    const isStat = rest.includes('--stat') || rest.includes('--numstat') || rest.includes('--shortstat');
    const files: string[] = [];
    let afterDashDash = false;
    for (const r of rest) {
      if (r === '--') {
        afterDashDash = true;
        continue;
      }
      if (!afterDashDash && r.startsWith('-')) continue;
      if (afterDashDash || r.includes('/') || r.includes('\\') || CODE_EXT_RE.test(r)) {
        files.push(r);
      }
    }
    const suffix = files.length > 0 ? ` on ${formatFileSuffix(files)}` : '';
    if (isCheck) return { kind: 'command', phrase: `git diff check${suffix}`, files, tag: 'git-diff-check' };
    if (isStat) return { kind: 'command', phrase: `git diff stats${suffix}`, files, tag: 'git-diff-stat' };
    return { kind: 'command', phrase: `git diff${suffix}`, files, tag: 'git-diff' };
  }
  if (sub === 'show') {
    const target = rest.find((r) => !r.startsWith('-')) || '';
    if (target) {
      const colonIdx = target.indexOf(':');
      const pathPart = colonIdx >= 0 ? target.slice(colonIdx + 1) : target;
      if (pathPart && (pathPart.includes('/') || CODE_EXT_RE.test(pathPart))) {
        return { kind: 'command', phrase: `git show on ${baseName(pathPart)}` };
      }
    }
    return { kind: 'command', phrase: 'git show' };
  }
  if (sub === 'worktree') {
    const action = rest.find((r) => !r.startsWith('-'));
    return { kind: 'command', phrase: action ? `git worktree ${action}` : 'git worktree' };
  }
  if (
    sub === 'log' ||
    sub === 'commit' ||
    sub === 'push' ||
    sub === 'pull' ||
    sub === 'fetch' ||
    sub === 'branch' ||
    sub === 'checkout' ||
    sub === 'switch' ||
    sub === 'add' ||
    sub === 'rev-parse' ||
    sub === 'stash' ||
    sub === 'rebase' ||
    sub === 'merge' ||
    sub === 'reset' ||
    sub === 'clone' ||
    sub === 'init' ||
    sub === 'tag'
  ) {
    return { kind: 'command', phrase: `git ${sub}` };
  }
  return { kind: 'command', phrase: `git ${sub}` };
}

function classifySinglePipeSegment(rawSegment: string): ClauseResult {
  const seg = stripRedirections(rawSegment).trim();
  const tokens = tokenizeArgs(seg);
  if (tokens.length === 0) return { kind: 'command', phrase: 'command' };

  const rawHead = tokens[0];
  const head = baseName(rawHead).toLowerCase();

  // Read: sed -n 'A,Bp' file (non-in-place)
  if (head === 'sed') {
    const isInPlace = tokens.slice(1).some((t) => t === '-i' || t.startsWith('-i') || t === '--in-place');
    if (isInPlace) {
      let hasScript = false;
      const files: string[] = [];
      for (let i = 1; i < tokens.length; i += 1) {
        const t = tokens[i];
        if (t === '-e' || t === '--expression') {
          hasScript = true;
          i += 1;
          continue;
        }
        if (t.startsWith('--expression=')) {
          hasScript = true;
          continue;
        }
        if (
          t === '-i' ||
          t.startsWith('-i') ||
          t === '--in-place' ||
          t.startsWith('--in-place=') ||
          t === '-E' ||
          t === '-r' ||
          t === '-n' ||
          t === '--regexp-extended'
        ) {
          continue;
        }
        if (t.startsWith('-')) continue;
        if (!hasScript) {
          hasScript = true;
          continue;
        }
        if (t.includes('/') || t.includes('\\') || CODE_EXT_RE.test(t)) {
          files.push(t);
        }
      }
      return {
        kind: 'command',
        phrase: files.length > 0 ? `sed edit on ${formatFileSuffix(files)}` : 'sed edit',
      };
    }
    const isQuiet = tokens.slice(1).includes('-n');
    const nonFlags = tokens.slice(1).filter((t) => !t.startsWith('-'));
    if (isQuiet && nonFlags.length >= 2) {
      const lineRange = parseSedLineRange(nonFlags[0]);
      const filePath = nonFlags[1];
      return {
        kind: 'read',
        phrase: lineRange ? `${baseName(filePath)} ${lineRange}` : baseName(filePath),
        fileName: baseName(filePath),
        filePath,
        lineRange,
      };
    }
  }

  // Read: head -n N file / head -N file
  if (head === 'head') {
    let lines: string | undefined;
    const files: string[] = [];
    for (let i = 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      if ((t === '-n' || t === '--lines') && i + 1 < tokens.length) {
        lines = tokens[i + 1].replace(/^[-+]/, '');
        i += 1;
      } else if (/^-\d+$/.test(t)) {
        lines = t.slice(1);
      } else if (!t.startsWith('-')) {
        files.push(t);
      }
    }
    if (files.length > 0) {
      const filePath = files[0];
      const lineRange = lines ? `#L1-${lines}` : undefined;
      return {
        kind: 'read',
        phrase: lineRange ? `${baseName(filePath)} ${lineRange}` : baseName(filePath),
        fileName: baseName(filePath),
        filePath,
        lineRange,
      };
    }
  }

  // Read: tail -n N file / tail -N file
  if (head === 'tail') {
    const files: string[] = [];
    for (let i = 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      if ((t === '-n' || t === '--lines') && i + 1 < tokens.length) {
        i += 1;
      } else if (/^-\d+$/.test(t) || t.startsWith('-')) {
        continue;
      } else {
        files.push(t);
      }
    }
    if (files.length > 0) {
      const filePath = files[0];
      return {
        kind: 'read',
        phrase: baseName(filePath),
        fileName: baseName(filePath),
        filePath,
      };
    }
  }

  // Read: cat file (no redirection / heredoc)
  if (head === 'cat' && !/[<>]/.test(seg)) {
    const files = tokens.slice(1).filter((t) => !t.startsWith('-'));
    if (files.length > 0) {
      const filePath = files[0];
      return {
        kind: 'read',
        phrase: baseName(filePath),
        fileName: baseName(filePath),
        filePath,
      };
    }
  }

  // Read: Get-Content file
  if (head === 'get-content' || head === 'gc') {
    let filePath = '';
    let firstCount: string | undefined;
    for (let i = 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      const low = t.toLowerCase();
      if ((low === '-path' || low === '-literalpath') && i + 1 < tokens.length) {
        filePath = tokens[i + 1];
        i += 1;
      } else if ((low === '-first' || low === '-totalcount' || low === '-head') && i + 1 < tokens.length) {
        firstCount = tokens[i + 1];
        i += 1;
      } else if (low.startsWith('-')) {
        continue;
      } else if (!filePath) {
        filePath = t;
      }
    }
    if (filePath && !filePath.startsWith('$')) {
      const lineRange = firstCount ? `#L1-${firstCount}` : undefined;
      return {
        kind: 'read',
        phrase: lineRange ? `${baseName(filePath)} ${lineRange}` : baseName(filePath),
        fileName: baseName(filePath),
        filePath,
        lineRange,
      };
    }
  }

  // Search: rg / grep / egrep / fgrep / ag
  if (/^(?:rg|ripgrep|grep|egrep|fgrep|ag)$/.test(head)) {
    return classifySearchClause(tokens, 1);
  }

  // Search: Select-String
  if (head === 'select-string') {
    return classifySelectString(tokens);
  }

  // List: ls / dir / Get-ChildItem / tree
  if (/^(?:ls|dir|get-childitem|gci|tree)$/.test(head)) {
    const dirs: string[] = [];
    for (let i = 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      const low = t.toLowerCase();
      if (low === '-include' || low === '-exclude' || low === '-filter' || low === '-depth') {
        i += 1;
        continue;
      }
      if (t.startsWith('-')) continue;
      dirs.push(t);
    }
    const dirLabel = extractTargetLabel(dirs);
    return {
      kind: 'list',
      phrase: dirLabel ? `files in ${dirLabel}` : 'files',
      filePath: dirs[0],
    };
  }

  // List: find <dir> ...
  if (head === 'find') {
    const dir = tokens[1] && !tokens[1].startsWith('-') ? tokens[1] : '';
    const nameIdx = tokens.findIndex((t) => t === '-name' || t === '-iname');
    const namePat = nameIdx >= 0 && nameIdx + 1 < tokens.length ? tokens[nameIdx + 1] : '';
    const dirLabel = dir && dir !== '.' ? baseName(dir) : '';
    if (namePat && dirLabel) return { kind: 'list', phrase: `${namePat} in ${dirLabel}`, filePath: dir };
    if (namePat) return { kind: 'list', phrase: namePat };
    return { kind: 'list', phrase: dirLabel ? `files in ${dirLabel}` : 'files', filePath: dir || undefined };
  }

  // Git
  if (head === 'git') {
    return classifyGitClause(tokens);
  }

  // Node / node --test
  if (head === 'node' || head === 'node.exe') {
    if (tokens.includes('--test')) {
      const testFiles = tokens
        .slice(1)
        .filter((t) => !t.startsWith('-') && (t.includes('test') || CODE_EXT_RE.test(t)));
      if (testFiles.length > 0) {
        return { kind: 'command', phrase: `tests in ${formatFileSuffix(testFiles)}` };
      }
      const patTok = tokens.find((t) => t.startsWith('--test-name-pattern='));
      if (patTok) {
        const pat = formatPatternPreview(patTok.slice('--test-name-pattern='.length), 24);
        if (pat) return { kind: 'command', phrase: `"${pat}" tests` };
      }
      return { kind: 'command', phrase: 'Node tests' };
    }
    const scriptFile = tokens.slice(1).find((t) => !t.startsWith('-') && CODE_EXT_RE.test(t));
    if (scriptFile) return { kind: 'command', phrase: baseName(scriptFile) };
  }

  // npm / pnpm / yarn / bun
  if (/^(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?$/.test(head)) {
    const pm = head.replace(/\.(?:cmd|exe)$/i, '');
    let prefix = '';
    const rest: string[] = [];
    for (let i = 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      if ((t === '--prefix' || t === '-C') && i + 1 < tokens.length) {
        prefix = baseName(tokens[i + 1]);
        i += 1;
        continue;
      }
      if (t === '--') break;
      if (t.startsWith('-')) continue;
      rest.push(t);
    }
    const cmdName = (rest[0] || '').toLowerCase();
    const arg = rest[1] || '';
    const scope = prefix && prefix !== '.' ? prefix : pm;
    if (cmdName === 'test' || cmdName === 't') {
      return { kind: 'command', phrase: `${scope} tests`, tag: `${scope}-tests` };
    }
    if (cmdName === 'run' && arg) {
      if (/^test(?::|$)/i.test(arg)) {
        return { kind: 'command', phrase: `${scope} ${arg}`, tag: `${scope}-${arg}` };
      }
      return { kind: 'command', phrase: `${scope} ${arg}`, tag: `${scope}-${arg}` };
    }
    if (cmdName === 'install' || cmdName === 'i' || cmdName === 'ci') {
      return { kind: 'command', phrase: `${scope} ${cmdName === 'i' ? 'install' : cmdName}` };
    }
    if (cmdName === 'build') {
      return { kind: 'command', phrase: `${scope} build`, tag: `${scope}-build` };
    }
    if (cmdName) {
      return { kind: 'command', phrase: `${scope} ${cmdName}` };
    }
    return { kind: 'command', phrase: pm };
  }

  // Other test runners
  if (/^(?:vitest|jest|mocha|pytest)$/.test(head)) {
    const files = tokens.slice(1).filter((t) => !t.startsWith('-') && CODE_EXT_RE.test(t));
    if (files.length > 0) return { kind: 'command', phrase: `${head} on ${formatFileSuffix(files)}` };
    return { kind: 'command', phrase: head };
  }

  // rustfmt
  if (head === 'rustfmt' || head === 'rustfmt.exe') {
    const isCheck = tokens.includes('--check');
    const files = tokens.slice(1).filter((t) => !t.startsWith('-') && /\.rs$/i.test(t));
    const suffix = files.length > 0 ? ` on ${formatFileSuffix(files)}` : '';
    return {
      kind: 'command',
      phrase: `${isCheck ? 'rustfmt check' : 'rustfmt'}${suffix}`,
      files,
      tag: isCheck ? 'rustfmt-check' : 'rustfmt',
    };
  }

  // cargo
  if (head === 'cargo' || head === 'cargo.exe') {
    const sub = tokens.slice(1).find((t) => !t.startsWith('-')) || '';
    return { kind: 'command', phrase: sub ? `cargo ${sub}` : 'cargo' };
  }

  // TypeScript compiler
  if (head === 'tsc' || (head === 'npx' && tokens[1] === 'tsc')) {
    const isNoEmit = tokens.includes('--noEmit');
    return { kind: 'command', phrase: isNoEmit ? 'TypeScript check' : 'TypeScript build' };
  }

  // Linters / Formatters / Toolchains
  if (/^(?:eslint|prettier|biome|ruff|mypy)$/.test(head)) {
    const isCheck = tokens.includes('--check') || tokens.includes('check');
    return { kind: 'command', phrase: isCheck ? `${head} check` : head };
  }
  if (head === 'dart' || head === 'flutter' || head === 'go') {
    const sub = tokens.slice(1).find((t) => !t.startsWith('-')) || '';
    return { kind: 'command', phrase: sub ? `${head} ${sub}` : head };
  }
  if (head === 'gradlew' || head === 'gradlew.bat' || head === 'gradle') {
    const task = tokens.slice(1).find((t) => !t.startsWith('-')) || '';
    return { kind: 'command', phrase: task ? `gradle ${task}` : 'gradle' };
  }
  if (head === 'pip' || head === 'pip3' || head === 'uv') {
    const sub = tokens.slice(1).find((t) => !t.startsWith('-')) || '';
    return { kind: 'command', phrase: sub ? `${head} ${sub}` : head };
  }

  // Scripts
  if (/^(?:python3?|py|pwsh|powershell|bash|sh|zsh)(?:\.exe)?$/.test(head)) {
    const fileIdx = tokens.findIndex((t) => t.toLowerCase() === '-file');
    const script =
      fileIdx >= 0 && fileIdx + 1 < tokens.length
        ? tokens[fileIdx + 1]
        : tokens.slice(1).find((t) => !t.startsWith('-') && CODE_EXT_RE.test(t));
    if (script) return { kind: 'command', phrase: baseName(script) };
  }

  // Network requests
  if (/^(?:curl|wget|invoke-webrequest|iwr)$/.test(head)) {
    const urlTok = tokens.slice(1).find((t) => /^https?:\/\//i.test(t));
    if (urlTok) {
      const host = urlTok.match(/^https?:\/\/([^/:?#]+)/i)?.[1];
      if (host) return { kind: 'command', phrase: `HTTP request to ${host}` };
    }
    return { kind: 'command', phrase: 'HTTP request' };
  }

  // Common CLIs
  if (/^(?:docker|kubectl|gh|adb)$/.test(head)) {
    const sub = tokens.slice(1).find((t) => !t.startsWith('-')) || '';
    return { kind: 'command', phrase: sub ? `${head} ${sub}` : head };
  }
  if (head === 'wc') {
    const files = tokens.slice(1).filter((t) => !t.startsWith('-'));
    return {
      kind: 'command',
      phrase: files.length > 0 ? `wc on ${formatFileSuffix(files)}` : 'wc',
    };
  }
  if (/^(?:mkdir|rm|cp|mv)$/.test(head)) {
    const targets = tokens.slice(1).filter((t) => !t.startsWith('-'));
    const label = extractTargetLabel(targets);
    return { kind: 'command', phrase: label ? `${head} ${label}` : head };
  }

  return { kind: 'command', phrase: cleanCommandForDisplay(seg) };
}

function classifyClause(rawClause: string): ClauseResult {
  const withoutFallback = stripFallbackEcho(rawClause);
  const inline = trySummarizeInlineScript(withoutFallback);
  if (inline) return inline;

  const psRead = trySummarizePowerShellReadScript(withoutFallback);
  if (psRead) return psRead;

  const pipes = splitTopLevelPipes(withoutFallback);
  if (pipes.length >= 2) {
    const first = pipes[0].trim();
    const firstHead = baseName(tokenizeArgs(first)[0] || '').toLowerCase();
    const last = pipes[pipes.length - 1].trim();
    const lastHead = baseName(tokenizeArgs(last)[0] || '').toLowerCase();

    // `nl -ba file.rs | sed -n '378,402p'`
    if (firstHead === 'nl' && lastHead === 'sed') {
      const nlTokens = tokenizeArgs(stripRedirections(first));
      const nlFiles = nlTokens.slice(1).filter((t) => !t.startsWith('-'));
      const sedTokens = tokenizeArgs(stripRedirections(last));
      const sedExpr = sedTokens.slice(1).find((t) => !t.startsWith('-')) || '';
      const lineRange = parseSedLineRange(sedExpr);
      if (nlFiles.length > 0) {
        const filePath = nlFiles[0];
        return {
          kind: 'read',
          phrase: lineRange ? `${baseName(filePath)} ${lineRange}` : baseName(filePath),
          fileName: baseName(filePath),
          filePath,
          lineRange,
        };
      }
    }

    // `cat file | head -N`
    if (firstHead === 'cat' && lastHead === 'head') {
      const catRes = classifySinglePipeSegment(first);
      const headTokens = tokenizeArgs(last);
      const nTok = headTokens.slice(1).find((t) => /^-\d+$/.test(t) || /^\d+$/.test(t));
      const lines = nTok ? nTok.replace(/^-/, '') : undefined;
      if (catRes.kind === 'read' && catRes.fileName) {
        const lineRange = lines ? `#L1-${lines}` : undefined;
        return {
          ...catRes,
          lineRange,
          phrase: lineRange ? `${catRes.fileName} ${lineRange}` : catRes.fileName,
        };
      }
    }

    // `Get-Content file | Select-Object -First N` or `-Skip A -First B`
    if ((firstHead === 'get-content' || firstHead === 'gc') && lastHead === 'select-object') {
      const gcRes = classifySinglePipeSegment(first);
      if (gcRes.kind === 'read' && gcRes.fileName) {
        const skipFirst = last.match(/-Skip\s+(\d+)\b[^|;]*-First\s+(\d+)\b/i);
        const firstOnly = last.match(/-First\s+(\d+)\b/i);
        let lineRange = gcRes.lineRange;
        if (skipFirst) {
          lineRange = `#L${Number(skipFirst[1]) + 1}-${Number(skipFirst[1]) + Number(skipFirst[2])}`;
        } else if (firstOnly) {
          lineRange = `#L1-${firstOnly[1]}`;
        }
        return {
          ...gcRes,
          lineRange,
          phrase: lineRange ? `${gcRes.fileName} ${lineRange}` : gcRes.fileName,
        };
      }
    }

    // `rg ... | head -N`, `grep ... | head -N`, `find ... | head -N`
    if (/^(?:head|tail|out-string|sort|uniq|wc)$/.test(lastHead)) {
      return classifySinglePipeSegment(first);
    }

    // `git diff ... | grep ...` or `git show ... | Select-String ...`
    if (firstHead === 'git') {
      return classifySinglePipeSegment(first);
    }

    // Otherwise fall back to classifying the leading command cleanly
    return classifySinglePipeSegment(first);
  }

  return classifySinglePipeSegment(withoutFallback);
}

function compactClausePhrase(c: ClauseResult): string {
  if (c.kind === 'read') return `read ${c.fileName || c.phrase}`;
  if (c.kind === 'search') return `search ${c.phrase}`;
  if (c.kind === 'list') return `list ${c.phrase}`;
  return c.phrase;
}

function aggregateClauses(clauses: ClauseResult[]): CommandSummaryResult {
  if (clauses.length === 1) {
    const c = clauses[0];
    if (c.kind === 'read' && c.fileName) {
      return {
        category: 'read',
        verb: 'Analyzed',
        fileName: c.fileName,
        filePath: c.filePath,
        lineRange: c.lineRange,
        livePhrase: `Analyzing ${c.fileName}…`,
      };
    }
    if (c.kind === 'search') {
      return {
        category: 'search',
        verb: 'Searched',
        summaryText: c.phrase,
        livePhrase: liveText('Searching', c.phrase, 44),
      };
    }
    if (c.kind === 'list') {
      return {
        category: 'other',
        verb: 'Listed',
        summaryText: c.phrase,
        livePhrase: liveText('Listing', c.phrase, 44),
      };
    }
    return {
      category: 'command',
      verb: 'Ran',
      summaryText: c.phrase,
      livePhrase: liveText('Running', c.phrase, 48),
    };
  }

  // All reads
  if (clauses.every((c) => c.kind === 'read' && c.fileName)) {
    const first = clauses[0];
    const uniqueFiles = Array.from(new Set(clauses.map((c) => c.fileName!)));
    if (uniqueFiles.length === 1) {
      const extra = clauses.length - 1;
      const lineRange = first.lineRange
        ? `${first.lineRange} (+${extra})`
        : extra > 0
          ? `(+${extra})`
          : undefined;
      return {
        category: 'read',
        verb: 'Analyzed',
        fileName: first.fileName,
        filePath: first.filePath,
        lineRange,
        livePhrase: `Analyzing ${first.fileName}…`,
      };
    }
    const others = uniqueFiles.length - 1;
    const moreLabel = `(+${others} ${others === 1 ? 'file' : 'files'})`;
    const lineRange = first.lineRange ? `${first.lineRange} ${moreLabel}` : moreLabel;
    return {
      category: 'read',
      verb: 'Analyzed',
      fileName: first.fileName,
      filePath: first.filePath,
      lineRange,
      livePhrase: `Analyzing ${first.fileName}…`,
    };
  }

  // All lists
  if (clauses.every((c) => c.kind === 'list')) {
    const withDir = clauses.find((c) => c.filePath && c.filePath !== '.');
    const summaryText = withDir ? `files in ${baseName(withDir.filePath!)}` : clauses[0].phrase;
    return {
      category: 'other',
      verb: 'Listed',
      summaryText,
      livePhrase: liveText('Listing', summaryText, 44),
    };
  }

  // All searches
  if (clauses.every((c) => c.kind === 'search')) {
    const unique = Array.from(new Set(clauses.map((c) => c.phrase)));
    const head = unique.slice(0, 2).join(', ');
    const summaryText = unique.length > 2 ? `${head} (+${unique.length - 2})` : head;
    return {
      category: 'search',
      verb: 'Searched',
      summaryText: oneLine(summaryText, 72),
      livePhrase: liveText('Searching', summaryText, 44),
    };
  }

  // Tidy command pairs
  if (clauses.every((c) => c.kind === 'command')) {
    const tags = new Set(clauses.map((c) => c.tag).filter(Boolean));
    // git status + git diff
    if (
      tags.has('git-status') &&
      (tags.has('git-diff') || tags.has('git-diff-stat') || tags.has('git-diff-check')) &&
      clauses.length === 2
    ) {
      return {
        category: 'command',
        verb: 'Ran',
        summaryText: 'git status and diff check',
        livePhrase: 'Running git status and diff check…',
      };
    }

    // npm tests + npm build (or <scope> tests + <scope> build)
    if (clauses.length === 2) {
      const a = clauses[0].phrase.match(/^(\S+)\s+tests?$/);
      const b = clauses[1].phrase.match(/^(\S+)\s+build$/);
      if (a && b && a[1] === b[1]) {
        const text = `${a[1]} test and build`;
        return {
          category: 'command',
          verb: 'Ran',
          summaryText: text,
          livePhrase: `Running ${text}…`,
        };
      }
    }

    // All git diff
    if (clauses.every((c) => c.tag === 'git-diff' || c.tag === 'git-diff-stat' || c.tag === 'git-diff-check')) {
      const allFiles = clauses.flatMap((c) => c.files || []);
      const isCheck = clauses.every((c) => c.tag === 'git-diff-check');
      const isStat = clauses.every((c) => c.tag === 'git-diff-stat');
      const label = isCheck ? 'git diff check' : isStat ? 'git diff stats' : 'git diff';
      const suffix = allFiles.length > 0 ? ` on ${formatFileSuffix(allFiles)}` : '';
      const text = `${label}${suffix}`;
      return {
        category: 'command',
        verb: 'Ran',
        summaryText: oneLine(text, 72),
        livePhrase: liveText('Running', text, 48),
      };
    }

    // All rustfmt / rustfmt check
    if (clauses.every((c) => c.tag === 'rustfmt' || c.tag === 'rustfmt-check')) {
      const allFiles = clauses.flatMap((c) => c.files || []);
      const hasFormat = tags.has('rustfmt');
      const hasCheck = tags.has('rustfmt-check');
      const label =
        hasFormat && hasCheck ? 'rustfmt and check' : hasCheck ? 'rustfmt check' : 'rustfmt';
      const suffix = allFiles.length > 0 ? ` on ${formatFileSuffix(allFiles)}` : '';
      const text = `${label}${suffix}`;
      return {
        category: 'command',
        verb: 'Ran',
        summaryText: oneLine(text, 72),
        livePhrase: liveText('Running', text, 48),
      };
    }
  }

  // General multi-clause fallback
  const uniquePhrases = Array.from(new Set(clauses.map(compactClausePhrase)));
  const joined = uniquePhrases.slice(0, 2).join(', ');
  const summaryText =
    uniquePhrases.length > 2 ? `${joined} (+${uniquePhrases.length - 2})` : joined;
  return {
    category: 'command',
    verb: 'Ran',
    summaryText: oneLine(summaryText, 72),
    livePhrase: liveText('Running', summaryText, 48),
  };
}

function tryExtractLeadingShellComment(unwrapped: string): CommandSummaryResult | null {
  const lines = unwrapped.replace(/\r\n/g, '\n').split('\n');
  let firstIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim()) {
      firstIdx = i;
      break;
    }
  }
  if (firstIdx < 0) return null;

  const first = lines[firstIdx].trim();
  if (!first.startsWith('#')) return null;
  if (first.startsWith('#!')) return null;
  if (/^#(?:region|endregion|pragma|include|define|ifdef|ifndef|endif|if|else)\b/i.test(first)) {
    return null;
  }

  const hasCodeAfter = lines
    .slice(firstIdx + 1)
    .some((l) => {
      const t = l.trim();
      return t.length > 0 && !t.startsWith('#');
    });
  if (!hasCodeAfter) return null;

  const comment = first
    .replace(/^#+\s*/, '')
    .replace(/\s+/g, ' ')
    .replace(/\.+$/, '')
    .trim();
  if (
    comment.length < 4 ||
    comment.length > 96 ||
    !/[A-Za-z\u4e00-\u9fff]/.test(comment) ||
    /^[-=*#_~]+$/.test(comment)
  ) {
    return null;
  }

  const formatted = formatExplicitSummary(comment);
  return {
    category: 'command',
    verb: 'Ran',
    summaryText: formatted,
    livePhrase: liveText('Running', formatted, 48),
  };
}

function isSafeFileName(name?: string): boolean {
  if (!name) return false;
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 120) return false;
  if (trimmed === '.' || trimmed === '..') return false;
  if (/[\x00-\x1f\x7f"'`;|&<>$(){}]/.test(trimmed)) return false;
  return /[A-Za-z0-9\u4e00-\u9fff]/.test(trimmed);
}

function isSafeSummaryText(text?: string): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/^(?:""|"|')(?:\s|$)/.test(trimmed)) return false;
  return /[A-Za-z0-9\u4e00-\u9fff]/.test(trimmed);
}

function sanitizeSummaryResult(
  res: CommandSummaryResult,
  unwrapped: string,
): CommandSummaryResult {
  const safeFallback = (): CommandSummaryResult => {
    const fb = cleanCommandForDisplay(unwrapped);
    return {
      category: 'command',
      verb: 'Ran',
      summaryText: fb,
      livePhrase: liveText('Running', fb, 48),
    };
  };

  if (res.category === 'read') {
    if (!isSafeFileName(res.fileName)) return safeFallback();
  } else if (!isSafeSummaryText(res.summaryText)) {
    return safeFallback();
  }

  const cleanLive = res.livePhrase.replace(/…{2,}/g, '…');
  return cleanLive === res.livePhrase ? res : { ...res, livePhrase: cleanLive };
}

export function summarizeCommandStep(
  rawCommand: string,
  explicitSummary?: string,
  fallbackLabel?: string,
): CommandSummaryResult {
  const explicit = explicitSummary ? explicitSummary.trim() : '';
  if (explicit) {
    const formatted = formatExplicitSummary(explicit);
    return {
      category: 'command',
      verb: 'Ran',
      summaryText: formatted,
      livePhrase: liveText('Running', formatted, 48),
    };
  }

  const trimmedRaw = rawCommand.trim();
  if (!trimmedRaw) {
    const fb = fallbackLabel ? oneLine(fallbackLabel, 48) : 'command';
    return {
      category: 'command',
      verb: 'Ran',
      summaryText: fb,
      livePhrase: liveText('Running', fb, 48),
    };
  }

  const unwrapped = unwrapShellCommand(trimmedRaw);

  // Respect explicit leading `# comment` on multi-line bash / PowerShell commands
  const leadingComment = tryExtractLeadingShellComment(unwrapped);
  if (leadingComment) {
    return sanitizeSummaryResult(leadingComment, unwrapped);
  }

  // Check whole-command scripts BEFORE splitting on `;` or `\n`
  const wholeInline = trySummarizeInlineScript(unwrapped);
  if (wholeInline) {
    return sanitizeSummaryResult(aggregateClauses([wholeInline]), unwrapped);
  }
  const wholePsRead = trySummarizePowerShellReadScript(unwrapped);
  if (wholePsRead) {
    return sanitizeSummaryResult(aggregateClauses([wholePsRead]), unwrapped);
  }

  const rawClauses = splitTopLevelClauses(unwrapped);
  const meaningful = rawClauses.filter((c) => !isIgnorableClause(c));
  const substantive = meaningful.filter((c) => !isVersionProbeClause(c));
  const chosen =
    substantive.length > 0
      ? substantive
      : meaningful.length > 0
        ? meaningful
        : [unwrapped];

  const classified = chosen.map((c) => classifyClause(stripBenignTail(c)));
  return sanitizeSummaryResult(aggregateClauses(classified), unwrapped);
}
