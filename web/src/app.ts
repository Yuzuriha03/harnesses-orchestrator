import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

type JobStatus = 'queued' | 'running' | 'done' | 'error' | 'cancelled';
type HarnessType = 'pi' | 'codex' | 'claude' | 'gemini' | 'opencode' | 'dsh' | 'custom';
type ModelRole = 'execution' | 'advisor' | 'both';
type AdvisorReviewMode = 'off' | 'selective' | 'always';

interface DispatchPolicy {
  advisorReviewMode: AdvisorReviewMode;
  advisorDefaultEffort: string;
  advisorMaxProactiveEffort: string;
  advisorUserGatedEfforts: string[];
  advisorMaxRetries: number;
  skipFrontend: boolean;
  skipPureText: boolean;
  skipTrivial: boolean;
  enableParallel: boolean;
  customNotes?: string;
}

interface JobUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  reasoning_tokens?: number;
  total_tokens?: number;
}

interface JobSummary {
  job_id: string;
  label?: string | null;
  backend: string;
  harness_id?: string;
  model: string;
  reasoning_effort?: string | null;
  status: JobStatus;
  workdir?: string | null;
  worktree?: string | null;
  session_id?: string | null;
  prompt_preview?: string;
  started_at_ms: number;
  finished_at_ms?: number | null;
  elapsed_seconds: number;
  event_count: number;
  last_activity?: string;
  usage?: JobUsage | null;
  from_history?: boolean;
  pending_followups?: number;
  steered_to_job_id?: string | null;
  steered_from_job_id?: string | null;
  last_event_at_ms?: number;
  idle_seconds?: number;
  fallback_used?: boolean;
  fallback_from?: string | null;
}

interface JobDetail extends JobSummary {
  prompt?: string;
  final_output?: string | null;
  error?: string | null;
  context_files?: string[];
}

interface StreamEvent {
  seq: number;
  ts_ms: number;
  kind: 'status' | 'thinking' | 'tool_call' | 'tool_result' | 'message' | 'stderr' | 'error' | string;
  title?: string;
  text: string;
}

interface HarnessConfig {
  id: string;
  type: HarnessType;
  displayName: string;
  enabled: boolean;
  command?: string;
  extraArgs?: string[];
  env?: Record<string, string>;
  argsTemplate?: string[];
  resumeArgsTemplate?: string[];
  promptMode?: 'stdin' | 'arg';
  outputMode?: 'text' | 'jsonl';
}

interface ModelProfile {
  id: string;
  label: string;
  harness: string;
  model: string;
  aliases?: string[];
  role: ModelRole;
  supportedEfforts?: string[];
  defaultEffort?: string | null;
  userGatedEfforts?: string[];
  defaultSandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
}

interface UserConfig {
  version: 1;
  maxWorkers: number;
  defaultTimeoutSeconds: number;
  persistentTimeoutSeconds: number;
  defaultIdleTimeoutSeconds?: number;
  defaultExecutionProfile: string;
  defaultAdvisorProfile: string;
  fallbackExecutionProfile?: string;
  fallbackAdvisorProfile?: string;
  persistHistory: boolean;
  policy: DispatchPolicy;
  harnesses: Record<string, HarnessConfig>;
  models: ModelProfile[];
}

interface ProbeResult {
  id: string;
  type: HarnessType;
  displayName: string;
  enabled: boolean;
  installed: boolean;
  resolvedPath?: string | null;
  version?: string | null;
  error?: string | null;
}

interface DiscoveredModel {
  harness: string;
  harnessType: HarnessType;
  model: string;
  label: string;
  suggestedId: string;
  supportedEfforts: string[];
  defaultEffort: string | null;
  source: string;
  alreadyConfigured: boolean;
}

interface HarnessDiscoverySummary {
  harness: string;
  harnessType: HarnessType;
  displayName: string;
  enabled: boolean;
  count: number;
  sources: string[];
  error: string | null;
}

interface ModelDiscoveryResult {
  models: DiscoveredModel[];
  harnesses: HarnessDiscoverySummary[];
}

type FilterMode = 'all' | 'active' | 'done' | 'error';
type MainTab = 'workers' | 'settings';

const ACTIVE_POLL_MS = 850;
const IDLE_POLL_MS = 3000;

const app = new App({ name: 'Workers Monitor', version: '0.7.0' }, {});

let activeTab: MainTab = 'workers';
let jobs: JobSummary[] = [];
let selectedJobId: string | null = null;
let selectedDetail: JobDetail | null = null;
let loadedEvents: StreamEvent[] = [];
let nextSeq = 0;
let filterMode: FilterMode = 'all';
let searchQuery = '';
let autoFollow = true;
let pollTimer: number | null = null;
let pollingInFlight = false;
let canSendChat = false;
let promptExpanded = false;
let lastRenderedSignature = '';

let currentConfig: UserConfig | null = null;
let currentConfigPath = '';
let probesById = new Map<string, ProbeResult>();
let discoveredModels: DiscoveredModel[] = [];
let discoveredHarnesses: HarnessDiscoverySummary[] = [];
let discoverHarnessFilter = 'all';
let discoverSearchQuery = '';
const selectedDiscoveredKeys = new Set<string>();
const openHarnessIds = new Set<string>();
const openModelIds = new Set<string>();
const openGroupKeys = new Set<string>();
const openStepKeys = new Set<string>();

const el = {
  tabWorkers: document.getElementById('tab-workers') as HTMLButtonElement,
  tabSettings: document.getElementById('tab-settings') as HTMLButtonElement,
  panelWorkers: document.getElementById('panel-workers') as HTMLDivElement,
  panelSettings: document.getElementById('panel-settings') as HTMLDivElement,
  runningPill: document.getElementById('running-pill') as HTMLSpanElement,
  runningCount: document.getElementById('running-count') as HTMLSpanElement,
  refreshBtn: document.getElementById('refresh-btn') as HTMLButtonElement,
  clearBtn: document.getElementById('clear-btn') as HTMLButtonElement,
  jobSearch: document.getElementById('job-search') as HTMLInputElement,
  jobList: document.getElementById('job-list') as HTMLUListElement,
  emptyList: document.getElementById('empty-list') as HTMLDivElement,
  detailEmpty: document.getElementById('detail-empty') as HTMLDivElement,
  detailBody: document.getElementById('detail-body') as HTMLDivElement,
  detailStatusDot: document.getElementById('detail-status-dot') as HTMLSpanElement,
  detailTitle: document.getElementById('detail-title') as HTMLHeadingElement,
  detailMetaSummary: document.getElementById('detail-meta-summary') as HTMLSpanElement,
  detailIdle: document.getElementById('detail-idle') as HTMLSpanElement,
  detailFallback: document.getElementById('detail-fallback') as HTMLSpanElement,
  moreActionsMenu: document.getElementById('more-actions-menu') as HTMLDetailsElement,
  copySessionBtn: document.getElementById('copy-session-btn') as HTMLButtonElement,
  copyOutputBtn: document.getElementById('copy-output-btn') as HTMLButtonElement,
  exportMdBtn: document.getElementById('export-md-btn') as HTMLButtonElement,
  sendChatBtn: document.getElementById('send-chat-btn') as HTMLButtonElement,
  cancelBtn: document.getElementById('cancel-btn') as HTMLButtonElement,
  promptBubble: document.getElementById('prompt-bubble') as HTMLDivElement,
  detailPromptText: document.getElementById('detail-prompt-text') as HTMLDivElement,
  promptExpandBtn: document.getElementById('prompt-expand-btn') as HTMLButtonElement,
  contextFilesBar: document.getElementById('context-files-bar') as HTMLDivElement,
  worktreeBar: document.getElementById('worktree-bar') as HTMLDivElement,
  detailWorktree: document.getElementById('detail-worktree') as HTMLSpanElement,
  wtDiffBtn: document.getElementById('wt-diff-btn') as HTMLButtonElement,
  wtApplyBtn: document.getElementById('wt-apply-btn') as HTMLButtonElement,
  wtRemoveBtn: document.getElementById('wt-remove-btn') as HTMLButtonElement,
  wtDiffDetails: document.getElementById('wt-diff-details') as HTMLDetailsElement,
  wtDiffPre: document.getElementById('wt-diff-pre') as HTMLPreElement,
  timelinePane: document.getElementById('timeline-pane') as HTMLDivElement,
  eventStream: document.getElementById('event-stream') as HTMLDivElement,
  jumpBottomBtn: document.getElementById('jump-bottom-btn') as HTMLButtonElement,
  steerBar: document.getElementById('steer-bar') as HTMLDivElement,
  steerLinksRow: document.getElementById('steer-links-row') as HTMLDivElement,
  steerQueuedPill: document.getElementById('steer-queued-pill') as HTMLSpanElement,
  steerFromBtn: document.getElementById('steer-from-btn') as HTMLButtonElement,
  steerToBtn: document.getElementById('steer-to-btn') as HTMLButtonElement,
  steerFeedback: document.getElementById('steer-feedback') as HTMLSpanElement,
  steerForm: document.getElementById('steer-form') as HTMLFormElement,
  steerInput: document.getElementById('steer-input') as HTMLInputElement,
  steerFollowupBtn: document.getElementById('steer-followup-btn') as HTMLButtonElement,
  steerInterruptBtn: document.getElementById('steer-interrupt-btn') as HTMLButtonElement,
  settingsBanner: document.getElementById('settings-banner') as HTMLDivElement,
  settingsForm: document.getElementById('settings-form') as HTMLFormElement,
  copyConfigPathBtn: document.getElementById('copy-config-path-btn') as HTMLButtonElement,
  probeAllBtn: document.getElementById('probe-all-btn') as HTMLButtonElement,
  discoverModelsBtn: document.getElementById('discover-models-btn') as HTMLButtonElement,
  discoverModelsBtnInline: document.getElementById('discover-models-btn-inline') as HTMLButtonElement,
  resetConfigBtn: document.getElementById('reset-config-btn') as HTMLButtonElement,
  saveConfigBtn: document.getElementById('save-config-btn') as HTMLButtonElement,
  discoverPanel: document.getElementById('discover-panel') as HTMLDivElement,
  discoverSummary: document.getElementById('discover-summary') as HTMLElement,
  discoverSub: document.getElementById('discover-sub') as HTMLSpanElement,
  discoverCloseBtn: document.getElementById('discover-close-btn') as HTMLButtonElement,
  discoverSearch: document.getElementById('discover-search') as HTMLInputElement,
  discoverHarnessFilters: document.getElementById('discover-harness-filters') as HTMLDivElement,
  discoverList: document.getElementById('discover-list') as HTMLUListElement,
  discoverEmpty: document.getElementById('discover-empty') as HTMLDivElement,
  discoverSelectNewBtn: document.getElementById('discover-select-new-btn') as HTMLButtonElement,
  discoverClearSelBtn: document.getElementById('discover-clear-sel-btn') as HTMLButtonElement,
  discoverImportBtn: document.getElementById('discover-import-btn') as HTMLButtonElement,
  cfgMaxWorkers: document.getElementById('cfg-max-workers') as HTMLInputElement,
  cfgDefaultExec: document.getElementById('cfg-default-exec') as HTMLSelectElement,
  cfgDefaultAdvisor: document.getElementById('cfg-default-advisor') as HTMLSelectElement,
  cfgFallbackExec: document.getElementById('cfg-fallback-exec') as HTMLSelectElement,
  cfgFallbackAdvisor: document.getElementById('cfg-fallback-advisor') as HTMLSelectElement,
  cfgTimeout: document.getElementById('cfg-timeout') as HTMLInputElement,
  cfgPersistentTimeout: document.getElementById('cfg-persistent-timeout') as HTMLInputElement,
  cfgIdleTimeout: document.getElementById('cfg-idle-timeout') as HTMLInputElement,
  cfgPersistHistory: document.getElementById('cfg-persist-history') as HTMLInputElement,
  polReviewMode: document.getElementById('pol-review-mode') as HTMLSelectElement,
  polAdvisorEffort: document.getElementById('pol-advisor-effort') as HTMLSelectElement,
  polAdvisorMaxEffort: document.getElementById('pol-advisor-max-effort') as HTMLSelectElement,
  polGatedEfforts: document.getElementById('pol-gated-efforts') as HTMLInputElement,
  polAdvisorRetries: document.getElementById('pol-advisor-retries') as HTMLInputElement,
  polParallel: document.getElementById('pol-parallel') as HTMLInputElement,
  polSkipFrontend: document.getElementById('pol-skip-frontend') as HTMLInputElement,
  polSkipText: document.getElementById('pol-skip-text') as HTMLInputElement,
  polSkipTrivial: document.getElementById('pol-skip-trivial') as HTMLInputElement,
  polCustomNotes: document.getElementById('pol-custom-notes') as HTMLTextAreaElement,
  harnessesEditor: document.getElementById('harnesses-editor') as HTMLDivElement,
  addHarnessBtn: document.getElementById('add-harness-btn') as HTMLButtonElement,
  modelsEditor: document.getElementById('models-editor') as HTMLDivElement,
  addModelBtn: document.getElementById('add-model-btn') as HTMLButtonElement,
  rawJsonTextarea: document.getElementById('raw-json-textarea') as HTMLTextAreaElement,
  applyRawJsonBtn: document.getElementById('apply-raw-json-btn') as HTMLButtonElement,
  announcer: document.getElementById('announcer') as HTMLDivElement,
};

function announce(msg: string): void {
  el.announcer.textContent = '';
  requestAnimationFrame(() => {
    el.announcer.textContent = msg;
  });
}

function showBanner(msg: string, tone: 'success' | 'error' | 'info' = 'info'): void {
  el.settingsBanner.textContent = msg;
  el.settingsBanner.dataset.tone = tone;
  el.settingsBanner.hidden = false;
  announce(msg);
}

function formatElapsed(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0.0s';
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m ${s}s`;
}

function formatTokens(usage?: JobUsage | null): string {
  if (!usage) return '';
  const total = usage.total_tokens ?? ((usage.input_tokens ?? 0) + (usage.output_tokens ?? 0));
  if (!total) return '';
  const fmt = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  return `${fmt(total)} tok`;
}

function backendLabel(backend: string): string {
  const map: Record<string, string> = {
    pi: 'Pi',
    codex: 'Codex',
    claude: 'Claude',
    gemini: 'Gemini',
    opencode: 'OpenCode',
    dsh: 'DSH',
    custom: 'Custom',
  };
  return map[backend] || backend;
}

function shortPath(raw: string): string {
  const clean = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = clean.split('/').filter(Boolean);
  if (parts.length <= 2) return clean;
  return parts.slice(-2).join('/');
}

function baseName(raw: string): string {
  const clean = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = clean.split('/').filter(Boolean);
  return parts[parts.length - 1] || raw;
}

function oneLine(raw: string, maxLen = 72): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

function stripContextHeader(prompt: string): string {
  const match = prompt.match(/^\[Attached Context Files[^\]]*\]\r?\n(?:- [^\r\n]*\r?\n)+\r?\n([\s\S]*)$/);
  return match ? match[1].trim() : prompt.trim();
}

function summarizeToolCall(ev: StreamEvent): string {
  const title = (ev.title || '').trim();
  const toolName = title.replace(/^Tool call:\s*/i, '').trim().toLowerCase();
  const text = (ev.text || '').trim();
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      const cmd = typeof obj.command === 'string' ? obj.command : typeof obj.cmd === 'string' ? obj.cmd : '';
      if (cmd) return `Ran ${oneLine(cmd, 64)}`;
      const filePath =
        (typeof obj.path === 'string' && obj.path) ||
        (typeof obj.file_path === 'string' && obj.file_path) ||
        (typeof obj.filePath === 'string' && obj.filePath) ||
        (typeof obj.Path === 'string' && obj.Path) ||
        '';
      if (filePath) {
        if (/edit|write|patch|replace/i.test(toolName)) return `Edited ${baseName(filePath)}`;
        if (/read|view|open|cat/i.test(toolName)) return `Read ${baseName(filePath)}`;
        if (/list|ls|dir/i.test(toolName)) return `Listed ${baseName(filePath)}`;
        return `${title.replace(/^Tool call:\s*/i, '') || 'Tool'} ${baseName(filePath)}`;
      }
      const pattern =
        (typeof obj.pattern === 'string' && obj.pattern) ||
        (typeof obj.query === 'string' && obj.query) ||
        '';
      if (pattern) return `Searched "${oneLine(pattern, 52)}"`;
    } catch {
      // fall through
    }
  }
  const cleanTitle = title.replace(/^Tool call:\s*/i, '') || 'Action';
  if (!text) return cleanTitle;
  return `${cleanTitle} · ${oneLine(text, 56)}`;
}

/* Safe Pure-DOM Inline & Block Prose Renderer (Zero innerHTML) */
function appendInlineFormatted(parent: HTMLElement, text: string): void {
  const tokenRegex = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const tok = match[0];
    if (tok.startsWith('`') && tok.endsWith('`')) {
      const code = document.createElement('code');
      code.textContent = tok.slice(1, -1);
      parent.append(code);
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = tok.slice(2, -2);
      parent.append(strong);
    }
    lastIndex = match.index + tok.length;
  }
  if (lastIndex < text.length) {
    parent.append(document.createTextNode(text.slice(lastIndex)));
  }
}

function buildAssistantTurn(text: string): HTMLElement {
  const container = document.createElement('div');
  container.className = 'assistant-turn';

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (/^\s*```/.test(line)) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const pre = document.createElement('pre');
      pre.className = 'assistant-code';
      pre.textContent = codeLines.join('\n');
      container.append(pre);
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const h = document.createElement(headingMatch[1].length <= 2 ? 'h3' : 'h4');
      appendInlineFormatted(h, headingMatch[2].trim());
      container.append(h);
      i += 1;
      continue;
    }

    // Bullet / numbered list
    if (/^\s*(?:[-*•]|\d+[.)])\s+/.test(line)) {
      const ul = document.createElement('ul');
      while (i < lines.length && /^\s*(?:[-*•]|\d+[.)])\s+/.test(lines[i])) {
        const li = document.createElement('li');
        const cleaned = lines[i].replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '');
        appendInlineFormatted(li, cleaned);
        ul.append(li);
        i += 1;
      }
      container.append(ul);
      continue;
    }

    // Paragraph (join contiguous plain lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*(?:[-*•]|\d+[.)])\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    const p = document.createElement('p');
    appendInlineFormatted(p, paraLines.join('\n'));
    container.append(p);
  }

  return container;
}

interface PairedStep {
  key: string;
  label: string;
  inputText?: string;
  outputText?: string;
  isError: boolean;
}

type ThreadBlock =
  | { kind: 'activity'; key: string; steps: PairedStep[] }
  | { kind: 'message'; seq: number; text: string }
  | { kind: 'error'; seq: number; text: string };

/**
 * Transform raw stream events into a clean Antigravity-style conversation:
 * - Thinking chains are completely omitted (never shown).
 * - Consecutive tool calls + results are paired into single steps and collapsed
 *   into one quiet expandable activity group between assistant messages.
 * - Routine status/stderr chatter stays tucked inside the activity group.
 */
function buildThreadBlocks(events: StreamEvent[]): ThreadBlock[] {
  const blocks: ThreadBlock[] = [];
  let currentSteps: PairedStep[] = [];
  let currentGroupKey = '';

  const flushActivity = () => {
    if (currentSteps.length === 0) return;
    blocks.push({ kind: 'activity', key: currentGroupKey, steps: currentSteps });
    currentSteps = [];
    currentGroupKey = '';
  };

  for (const ev of events) {
    // Strictly hide thinking chains
    if (ev.kind === 'thinking') continue;

    if (ev.kind === 'message') {
      const txt = (ev.text || '').trim();
      if (!txt) continue;
      flushActivity();
      blocks.push({ kind: 'message', seq: ev.seq, text: txt });
      continue;
    }

    if (ev.kind === 'error') {
      const txt = (ev.text || ev.title || '').trim();
      if (!txt) continue;
      flushActivity();
      blocks.push({ kind: 'error', seq: ev.seq, text: txt });
      continue;
    }

    if (ev.kind === 'tool_call') {
      if (!currentGroupKey) currentGroupKey = `g-${ev.seq}`;
      currentSteps.push({
        key: `s-${ev.seq}`,
        label: summarizeToolCall(ev),
        inputText: (ev.text || '').trim() || undefined,
        isError: false,
      });
      continue;
    }

    if (ev.kind === 'tool_result') {
      const title = (ev.title || '').trim();
      const isErr = /^tool error/i.test(title) || /\berror\b/i.test(title);
      const out = (ev.text || '').trim();
      const prev = currentSteps[currentSteps.length - 1];
      // Pair directly with the preceding tool_call that has no output yet
      if (prev && prev.outputText === undefined) {
        prev.outputText = out;
        if (isErr) prev.isError = true;
      } else {
        if (!currentGroupKey) currentGroupKey = `g-${ev.seq}`;
        const firstLine = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
        currentSteps.push({
          key: `s-${ev.seq}`,
          label: firstLine ? oneLine(firstLine, 64) : (title || 'Step output'),
          outputText: out || undefined,
          isError: isErr,
        });
      }
      continue;
    }

    if (ev.kind === 'stderr') {
      const out = (ev.text || '').trim();
      if (!out) continue;
      if (!currentGroupKey) currentGroupKey = `g-${ev.seq}`;
      currentSteps.push({
        key: `s-${ev.seq}`,
        label: `stderr · ${oneLine(out, 58)}`,
        outputText: out,
        isError: false,
      });
      continue;
    }

    // Quietly ignore routine status events like "Started" / "Completed" / "Queued"
    // unless it's a meaningful transition like Fallback or Worktree applied
    if (ev.kind === 'status') {
      const t = (ev.title || '').toLowerCase();
      if (t.includes('fallback') || t.includes('worktree') || t.includes('follow-up')) {
        if (!currentGroupKey) currentGroupKey = `g-${ev.seq}`;
        currentSteps.push({
          key: `s-${ev.seq}`,
          label: ev.text ? `${ev.title}: ${oneLine(ev.text, 64)}` : (ev.title || 'Update'),
          isError: false,
        });
      }
    }
  }

  flushActivity();
  return blocks;
}

function buildActivityGroupElement(
  block: Extract<ThreadBlock, { kind: 'activity' }>,
  isLiveTail: boolean,
): HTMLElement {
  const details = document.createElement('details');
  details.className = 'activity-group';
  details.open = openGroupKeys.has(block.key);
  details.addEventListener('toggle', () => {
    if (details.open) openGroupKeys.add(block.key);
    else openGroupKeys.delete(block.key);
  });

  const summary = document.createElement('summary');
  summary.className = 'activity-summary';

  const chevron = document.createElement('span');
  chevron.className = 'activity-chevron';
  chevron.setAttribute('aria-hidden', 'true');
  chevron.textContent = '▸';

  const textSpan = document.createElement('span');
  textSpan.className = 'activity-summary-text';
  const count = block.steps.length;
  const lastStep = block.steps[count - 1];

  if (isLiveTail) {
    const dot = document.createElement('span');
    dot.className = 'pulse-dot';
    dot.setAttribute('aria-hidden', 'true');
    textSpan.textContent = `${lastStep.label} (${count} step${count === 1 ? '' : 's'})`;
    summary.append(chevron, dot, textSpan);
  } else {
    const errCount = block.steps.filter((s) => s.isError).length;
    const suffix = errCount > 0 ? ` · ${errCount} error${errCount === 1 ? '' : 's'}` : '';
    textSpan.textContent = `${count} step${count === 1 ? '' : 's'}${suffix}`;
    summary.append(chevron, textSpan);
  }

  const list = document.createElement('div');
  list.className = 'activity-steps';

  for (const step of block.steps) {
    const hasBody = Boolean(step.inputText || step.outputText);
    if (!hasBody) {
      const simple = document.createElement('div');
      simple.className = 'step-summary';
      const dot = document.createElement('span');
      dot.className = 'status-dot';
      dot.dataset.status = step.isError ? 'error' : 'done';
      const lbl = document.createElement('span');
      lbl.className = 'step-label';
      lbl.textContent = step.label;
      simple.append(dot, lbl);
      list.append(simple);
      continue;
    }

    const row = document.createElement('details');
    row.className = 'step-row';
    if (step.isError) row.dataset.isError = 'true';
    row.open = openStepKeys.has(step.key);
    row.addEventListener('toggle', () => {
      if (row.open) openStepKeys.add(step.key);
      else openStepKeys.delete(step.key);
    });

    const rowSummary = document.createElement('summary');
    rowSummary.className = 'step-summary';
    const dot = document.createElement('span');
    dot.className = 'status-dot';
    dot.dataset.status = step.isError ? 'error' : 'done';
    const lbl = document.createElement('span');
    lbl.className = 'step-label';
    lbl.textContent = step.label;
    rowSummary.append(dot, lbl);
    row.append(rowSummary);

    const body = document.createElement('div');
    body.className = 'step-body';
    if (step.inputText) {
      const preIn = document.createElement('pre');
      preIn.className = 'step-pre';
      preIn.textContent = step.inputText;
      body.append(preIn);
    }
    if (step.outputText) {
      const preOut = document.createElement('pre');
      preOut.className = 'step-pre';
      preOut.textContent = step.outputText;
      body.append(preOut);
    }
    row.append(body);
    list.append(row);
  }

  details.append(summary, list);
  return details;
}

function renderThread(job: JobDetail, force = false): void {
  const isActive = job.status === 'running' || job.status === 'queued';
  const sig = `${job.job_id}:${job.status}:${loadedEvents.length}:${job.final_output?.length ?? 0}:${job.error ?? ''}`;
  if (!force && sig === lastRenderedSignature) return;
  lastRenderedSignature = sig;

  const shouldStick = autoFollow;
  const blocks = buildThreadBlocks(loadedEvents);
  const frag = document.createDocumentFragment();

  let hasMessage = false;
  let hasError = false;
  blocks.forEach((block, idx) => {
    if (block.kind === 'activity') {
      const isLiveTail = isActive && idx === blocks.length - 1;
      frag.append(buildActivityGroupElement(block, isLiveTail));
    } else if (block.kind === 'message') {
      hasMessage = true;
      frag.append(buildAssistantTurn(block.text));
    } else if (block.kind === 'error') {
      hasError = true;
      const errDiv = document.createElement('div');
      errDiv.className = 'error-callout';
      errDiv.textContent = block.text;
      frag.append(errDiv);
    }
  });

  // Fallback when final_output or error exists without a streamed message/error event
  if (!hasMessage && job.final_output?.trim()) {
    frag.append(buildAssistantTurn(job.final_output.trim()));
  }
  if (!hasError && job.error?.trim()) {
    const errDiv = document.createElement('div');
    errDiv.className = 'error-callout';
    errDiv.textContent = job.error.trim();
    frag.append(errDiv);
  }

  // Quiet working indicator when active and no steps have arrived yet
  if (isActive && blocks.length === 0) {
    const working = document.createElement('div');
    working.className = 'working-line';
    const dot = document.createElement('span');
    dot.className = 'pulse-dot';
    dot.setAttribute('aria-hidden', 'true');
    const txt = document.createElement('span');
    txt.textContent = job.status === 'queued' ? 'Waiting for a worker slot...' : 'Working...';
    working.append(dot, txt);
    frag.append(working);
  }

  el.eventStream.replaceChildren(frag);
  if (shouldStick) {
    scrollToBottom();
  } else {
    el.jumpBottomBtn.hidden = false;
  }
}

function matchesFilter(job: JobSummary): boolean {
  if (filterMode === 'active' && job.status !== 'running' && job.status !== 'queued') return false;
  if (filterMode === 'done' && job.status !== 'done') return false;
  if (filterMode === 'error' && job.status !== 'error' && job.status !== 'cancelled') return false;
  if (searchQuery) {
    const hay = [job.label, job.job_id, job.model, job.backend, job.harness_id, job.last_activity, job.prompt_preview]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (!hay.includes(searchQuery)) return false;
  }
  return true;
}

function isNearBottom(node: HTMLElement): boolean {
  return node.scrollHeight - node.scrollTop - node.clientHeight < 48;
}

function scrollToBottom(): void {
  el.timelinePane.scrollTop = el.timelinePane.scrollHeight;
  autoFollow = true;
  el.jumpBottomBtn.hidden = true;
}

async function callAppTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T | null> {
  try {
    const result = await app.callServerTool({ name, arguments: args });
    if (result?.isError) {
      const errText = result.content?.find((b) => b.type === 'text');
      const msg = errText && 'text' in errText ? String(errText.text) : `${name} failed`;
      if (activeTab === 'settings') showBanner(msg, 'error');
      return null;
    }
    if (result?.structuredContent && typeof result.structuredContent === 'object') {
      return result.structuredContent as T;
    }
    const textBlock = result?.content?.find((b) => b.type === 'text');
    if (textBlock && 'text' in textBlock && typeof textBlock.text === 'string') {
      return JSON.parse(textBlock.text) as T;
    }
    return null;
  } catch (err) {
    if (activeTab === 'settings') showBanner(String(err), 'error');
    return null;
  }
}

function switchTab(next: MainTab): void {
  activeTab = next;
  const isWorkers = next === 'workers';
  el.tabWorkers.setAttribute('aria-selected', String(isWorkers));
  el.tabWorkers.tabIndex = isWorkers ? 0 : -1;
  el.tabSettings.setAttribute('aria-selected', String(!isWorkers));
  el.tabSettings.tabIndex = !isWorkers ? 0 : -1;
  el.panelWorkers.hidden = !isWorkers;
  el.panelSettings.hidden = isWorkers;

  if (!isWorkers && !currentConfig) {
    void loadSettings();
  }
}

function renderCounters(): void {
  const running = jobs.filter((j) => j.status === 'running' || j.status === 'queued').length;
  const finished = jobs.length - running;
  el.runningCount.textContent = String(running);
  el.runningPill.hidden = running === 0;
  el.clearBtn.hidden = finished === 0;
}

function groupJobChains(visible: JobSummary[]): JobSummary[][] {
  if (visible.length <= 1) return visible.map((j) => [j]);
  const byId = new Map(visible.map((j) => [j.job_id, j]));
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let cur = id;
    while (parent.get(cur) && parent.get(cur) !== cur) {
      cur = parent.get(cur)!;
    }
    let walk = id;
    while (parent.get(walk) && parent.get(walk) !== cur) {
      const next = parent.get(walk)!;
      parent.set(walk, cur);
      walk = next;
    }
    return cur;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (const job of visible) parent.set(job.job_id, job.job_id);

  const firstBySession = new Map<string, string>();
  for (const job of visible) {
    if (job.steered_from_job_id && byId.has(job.steered_from_job_id)) {
      union(job.job_id, job.steered_from_job_id);
    }
    if (job.steered_to_job_id && byId.has(job.steered_to_job_id)) {
      union(job.job_id, job.steered_to_job_id);
    }
    if (job.session_id) {
      const sKey = `${job.backend}\0${job.session_id}`;
      const existing = firstBySession.get(sKey);
      if (existing) union(job.job_id, existing);
      else firstBySession.set(sKey, job.job_id);
    }
  }

  const buckets = new Map<string, JobSummary[]>();
  for (const job of visible) {
    const root = find(job.job_id);
    const list = buckets.get(root);
    if (list) list.push(job);
    else buckets.set(root, [job]);
  }

  const chains = [...buckets.values()].map((group) => {
    group.sort((a, b) => {
      if (a.steered_to_job_id === b.job_id || b.steered_from_job_id === a.job_id) return -1;
      if (b.steered_to_job_id === a.job_id || a.steered_from_job_id === b.job_id) return 1;
      return a.started_at_ms - b.started_at_ms;
    });
    return group;
  });

  chains.sort((a, b) => {
    const maxA = Math.max(...a.map((j) => j.started_at_ms));
    const maxB = Math.max(...b.map((j) => j.started_at_ms));
    return maxB - maxA;
  });

  return chains;
}

function buildJobCardButton(
  job: JobSummary,
  options: { childTurn?: number; chainCount?: number } = {},
): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = options.childTurn ? 'job-card job-card-child' : 'job-card';
  if (job.job_id === selectedJobId) {
    btn.setAttribute('aria-current', 'true');
  }
  btn.addEventListener('click', () => {
    void selectJob(job.job_id);
  });

  const top = document.createElement('div');
  top.className = 'job-card-top';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'job-card-title-wrap';

  const dot = document.createElement('span');
  dot.className = 'status-dot';
  dot.dataset.status = job.status;
  dot.setAttribute('aria-hidden', 'true');

  const title = document.createElement('span');
  title.className = 'job-card-title';
  const prefix = options.childTurn ? `↳ #${options.childTurn} ` : '';
  title.textContent = `${prefix}${job.label || job.job_id}`;
  titleWrap.append(dot, title);

  const elapsed = document.createElement('span');
  elapsed.className = 'mono';
  elapsed.textContent = formatElapsed(job.elapsed_seconds);

  top.append(titleWrap, elapsed);

  const sub = document.createElement('div');
  sub.className = 'job-card-sub';
  const modelSpan = document.createElement('span');
  modelSpan.className = 'job-card-model';
  modelSpan.textContent = job.model;
  sub.append(modelSpan);

  let flagText = '';
  let flagWarn = false;
  if (job.status === 'running' && (job.idle_seconds ?? 0) >= 60) {
    flagText = `idle ${formatElapsed(job.idle_seconds ?? 0)}`;
    flagWarn = true;
  } else if ((job.pending_followups ?? 0) > 0) {
    flagText = `${job.pending_followups} queued`;
  } else if (job.fallback_used) {
    flagText = 'fallback';
  } else if (options.chainCount && options.chainCount > 1) {
    flagText = `${options.chainCount} turns`;
  }
  if (flagText) {
    const flag = document.createElement('span');
    flag.className = flagWarn ? 'job-card-flag warn mono' : 'job-card-flag';
    flag.textContent = flagText;
    sub.append(flag);
  }

  btn.append(top, sub);
  return btn;
}

function renderJobList(): void {
  renderCounters();
  const visible = jobs.filter(matchesFilter);
  el.emptyList.hidden = visible.length > 0;
  el.jobList.replaceChildren();

  const chains = groupJobChains(visible);
  for (const chain of chains) {
    const li = document.createElement('li');
    if (chain.length === 1) {
      li.append(buildJobCardButton(chain[0]));
      el.jobList.append(li);
      continue;
    }

    li.className = 'job-chain';
    li.append(buildJobCardButton(chain[0], { chainCount: chain.length }));

    const childrenList = document.createElement('ul');
    childrenList.className = 'job-chain-children';
    childrenList.setAttribute('role', 'list');
    for (let i = 1; i < chain.length; i += 1) {
      const childLi = document.createElement('li');
      childLi.append(buildJobCardButton(chain[i], { childTurn: i + 1 }));
      childrenList.append(childLi);
    }
    li.append(childrenList);
    el.jobList.append(li);
  }
}

function renderDetailHeader(job: JobDetail): void {
  el.detailEmpty.hidden = true;
  el.detailBody.hidden = false;

  el.detailStatusDot.dataset.status = job.status;
  el.detailTitle.textContent = job.label || job.job_id;

  const metaParts = [
    `${backendLabel(job.backend)} · ${job.model}`,
    job.reasoning_effort || null,
    formatElapsed(job.elapsed_seconds),
    formatTokens(job.usage) || null,
  ].filter(Boolean);
  el.detailMetaSummary.textContent = metaParts.join(' · ');

  const isIdleWarning = job.status === 'running' && (job.idle_seconds ?? 0) >= 60;
  el.detailIdle.hidden = !isIdleWarning;
  if (isIdleWarning) {
    el.detailIdle.textContent = `idle ${formatElapsed(job.idle_seconds ?? 0)}`;
  }

  el.detailFallback.hidden = !job.fallback_used;
  if (job.fallback_used) {
    el.detailFallback.textContent = job.fallback_from
      ? `fallback ← ${job.fallback_from}`
      : 'fallback';
  }

  if (job.session_id) {
    el.copySessionBtn.hidden = false;
    el.copySessionBtn.textContent = `Copy Session (${job.session_id.slice(0, 8)}…)`;
    el.copySessionBtn.dataset.sessionId = job.session_id;
  } else {
    el.copySessionBtn.hidden = true;
  }

  el.sendChatBtn.hidden = !canSendChat;

  // Compact user prompt bubble
  const cleanPrompt = stripContextHeader(job.prompt || job.prompt_preview || '');
  const ctxFiles = Array.isArray(job.context_files) ? job.context_files : [];
  el.promptBubble.hidden = !cleanPrompt && ctxFiles.length === 0;
  el.detailPromptText.textContent = cleanPrompt;
  el.detailPromptText.classList.toggle('clamped', !promptExpanded);
  const isLongPrompt = cleanPrompt.length > 180 || cleanPrompt.split('\n').length > 3;
  el.promptExpandBtn.hidden = !isLongPrompt;
  el.promptExpandBtn.textContent = promptExpanded ? 'Show less' : 'Show more';

  el.contextFilesBar.hidden = ctxFiles.length === 0;
  el.contextFilesBar.replaceChildren();
  for (const f of ctxFiles) {
    const pill = document.createElement('span');
    pill.className = 'file-pill';
    pill.textContent = baseName(f);
    pill.title = f;
    el.contextFilesBar.append(pill);
  }

  // Worktree dock above composer
  if (job.worktree) {
    el.worktreeBar.hidden = false;
    el.detailWorktree.textContent = `Isolated worktree · ${baseName(job.worktree)}`;
    el.detailWorktree.title = job.worktree;
  } else {
    el.worktreeBar.hidden = true;
    el.wtDiffDetails.hidden = true;
  }

  const isActive = job.status === 'running' || job.status === 'queued';
  el.cancelBtn.hidden = !isActive;
  el.cancelBtn.disabled = false;
  el.wtApplyBtn.disabled = isActive;
  el.wtApplyBtn.title = isActive
    ? 'Wait for the worker to finish before applying changes'
    : 'Check for conflicts and apply worktree changes to main workspace';

  renderSteerBar(job);
}

async function selectJob(jobId: string): Promise<void> {
  if (selectedJobId !== jobId) {
    selectedJobId = jobId;
    loadedEvents = [];
    nextSeq = 0;
    autoFollow = true;
    promptExpanded = false;
    lastRenderedSignature = '';
    openGroupKeys.clear();
    openStepKeys.clear();
    el.eventStream.replaceChildren();
    el.jumpBottomBtn.hidden = true;
    el.wtDiffDetails.hidden = true;
    el.steerFeedback.hidden = true;
    el.steerFeedback.textContent = '';
    el.moreActionsMenu.open = false;
    renderJobList();
  }
  await refreshSelectedJob();
}

async function refreshSelectedJob(): Promise<void> {
  if (!selectedJobId) return;
  const data = await callAppTool<{ job?: JobDetail; events?: StreamEvent[]; next_seq?: number }>('app_get_job', {
    job_id: selectedJobId,
    since_seq: nextSeq,
  });
  if (!data?.job) return;
  selectedDetail = data.job;
  renderDetailHeader(data.job);
  if (Array.isArray(data.events) && data.events.length > 0) {
    const existingSeqs = new Set(loadedEvents.map((e) => e.seq));
    for (const ev of data.events) {
      if (!existingSeqs.has(ev.seq)) {
        existingSeqs.add(ev.seq);
        loadedEvents.push(ev);
      }
    }
  }
  if (typeof data.next_seq === 'number') {
    nextSeq = Math.max(nextSeq, data.next_seq);
  }
  renderThread(data.job);
}

function applyJobList(nextJobs: JobSummary[]): void {
  jobs = nextJobs;
  if (!selectedJobId && jobs.length > 0) {
    const firstActive = jobs.find((j) => j.status === 'running' || j.status === 'queued');
    selectedJobId = (firstActive || jobs[0]).job_id;
  } else if (selectedJobId && !jobs.some((j) => j.job_id === selectedJobId)) {
    selectedJobId = jobs.length > 0 ? jobs[0].job_id : null;
    loadedEvents = [];
    nextSeq = 0;
    lastRenderedSignature = '';
    el.eventStream.replaceChildren();
    if (!selectedJobId) {
      selectedDetail = null;
      el.detailEmpty.hidden = false;
      el.detailBody.hidden = true;
    }
  }
  renderJobList();
}

async function refreshAll(): Promise<void> {
  if (pollingInFlight) return;
  pollingInFlight = true;
  try {
    const data = await callAppTool<{ jobs?: JobSummary[] }>('app_list_jobs', {});
    if (data?.jobs) {
      applyJobList(data.jobs);
    }
    if (selectedJobId && activeTab === 'workers') {
      await refreshSelectedJob();
    }
  } finally {
    pollingInFlight = false;
    scheduleNextPoll();
  }
}

function scheduleNextPoll(): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (document.hidden) return;
  const hasActive = jobs.some((j) => j.status === 'running' || j.status === 'queued');
  pollTimer = window.setTimeout(() => {
    void refreshAll();
  }, hasActive ? ACTIVE_POLL_MS : IDLE_POLL_MS);
}

/* ==================== Flat AGY Settings ==================== */

function parseCsv(val: string): string[] {
  return val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseArgsText(val: string): string[] {
  return val
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function renderProfileSelects(cfg: UserConfig): void {
  const fill = (select: HTMLSelectElement, current: string, allowEmpty = false) => {
    select.replaceChildren();
    if (allowEmpty) {
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = 'None';
      select.append(noneOpt);
    }
    for (const m of cfg.models) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label || `${m.harness} · ${m.model}`;
      select.append(opt);
    }
    select.value = current || '';
  };
  fill(el.cfgDefaultExec, cfg.defaultExecutionProfile);
  fill(el.cfgDefaultAdvisor, cfg.defaultAdvisorProfile);
  fill(el.cfgFallbackExec, cfg.fallbackExecutionProfile || '', true);
  fill(el.cfgFallbackAdvisor, cfg.fallbackAdvisorProfile || '', true);
}

function renderHarnessesEditor(cfg: UserConfig): void {
  el.harnessesEditor.replaceChildren();
  const entries = Object.values(cfg.harnesses);

  for (const h of entries) {
    const row = document.createElement('details');
    row.className = 'accordion-row';
    row.dataset.harnessId = h.id;
    row.open = openHarnessIds.has(h.id);
    row.addEventListener('toggle', () => {
      if (row.open) openHarnessIds.add(h.id);
      else openHarnessIds.delete(h.id);
    });

    const summary = document.createElement('summary');
    summary.className = 'accordion-summary';

    const left = document.createElement('div');
    left.className = 'accordion-left';

    const titleStack = document.createElement('div');
    titleStack.className = 'accordion-title-stack';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'accordion-title';
    titleSpan.textContent = h.displayName;
    const subSpan = document.createElement('span');
    subSpan.className = 'accordion-sub mono';
    subSpan.textContent = h.id === h.type ? h.id : `${h.id} · ${h.type}`;
    titleStack.append(titleSpan, subSpan);
    left.append(titleStack);

    const right = document.createElement('div');
    right.className = 'accordion-right';

    const probe = probesById.get(h.id);
    if (probe) {
      const badge = document.createElement('span');
      badge.className = 'status-badge';
      badge.dataset.status = probe.installed ? 'installed' : 'missing';
      badge.textContent = probe.installed
        ? (probe.version ? probe.version.slice(0, 18) : 'Installed')
        : 'Not found';
      right.append(badge);
    }

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'toggle-switch';
    cb.checked = h.enabled;
    cb.setAttribute('aria-label', `Enable ${h.displayName}`);
    cb.addEventListener('click', (e) => {
      e.stopPropagation();
    });
    cb.addEventListener('change', () => {
      h.enabled = cb.checked;
      syncRawJson();
    });

    const chevron = document.createElement('span');
    chevron.className = 'accordion-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.textContent = '▸';

    right.append(cb, chevron);
    summary.append(left, right);
    row.append(summary);

    const body = document.createElement('div');
    body.className = 'accordion-body';

    if (probe?.resolvedPath || probe?.error) {
      const info = document.createElement('div');
      info.className = 'probe-info mono';
      info.textContent = probe.installed ? `Path: ${probe.resolvedPath}` : `Probe: ${probe.error || 'Binary not found'}`;
      body.append(info);
    }

    const grid = document.createElement('div');
    grid.className = 'grid-fields';

    const makeTextField = (
      id: string,
      label: string,
      value: string,
      placeholder: string,
      onChange: (v: string) => void,
    ) => {
      const f = document.createElement('div');
      f.className = 'field';
      const l = document.createElement('label');
      l.htmlFor = id;
      l.textContent = label;
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.id = id;
      inp.value = value;
      inp.placeholder = placeholder;
      inp.autocapitalize = 'none';
      inp.spellcheck = false;
      inp.addEventListener('input', () => {
        onChange(inp.value);
        syncRawJson();
      });
      f.append(l, inp);
      return f;
    };

    grid.append(
      makeTextField(`h-cmd-${h.id}`, 'Command override', h.command || '', 'Auto-detect if blank', (v) => {
        h.command = v.trim() || undefined;
      }),
      makeTextField(`h-args-${h.id}`, 'Extra args', (h.extraArgs || []).join(' '), '--flag value', (v) => {
        const parsed = parseArgsText(v);
        h.extraArgs = parsed.length ? parsed : undefined;
      }),
    );

    if (h.type === 'custom') {
      grid.append(
        makeTextField(`h-tpl-${h.id}`, 'Args template', (h.argsTemplate || []).join(' '), '--model {{model}} {{prompt}}', (v) => {
          h.argsTemplate = parseArgsText(v);
        }),
        makeTextField(`h-rtpl-${h.id}`, 'Resume template', (h.resumeArgsTemplate || []).join(' '), '--resume {{session_id}}', (v) => {
          const parsed = parseArgsText(v);
          h.resumeArgsTemplate = parsed.length ? parsed : undefined;
        }),
      );

      const modeField = document.createElement('div');
      modeField.className = 'field';
      const ml = document.createElement('label');
      ml.htmlFor = `h-pmode-${h.id}`;
      ml.textContent = 'Prompt delivery';
      const sel = document.createElement('select');
      sel.id = `h-pmode-${h.id}`;
      for (const optVal of ['stdin', 'arg'] as const) {
        const o = document.createElement('option');
        o.value = optVal;
        o.textContent = optVal;
        sel.append(o);
      }
      sel.value = h.promptMode || 'stdin';
      sel.addEventListener('change', () => {
        h.promptMode = sel.value as 'stdin' | 'arg';
        syncRawJson();
      });
      modeField.append(ml, sel);
      grid.append(modeField);
    }

    body.append(grid);

    if (h.type === 'custom') {
      const foot = document.createElement('div');
      foot.className = 'accordion-body-footer';
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'danger-btn';
      delBtn.textContent = 'Remove harness';
      delBtn.addEventListener('click', () => {
        openHarnessIds.delete(h.id);
        delete cfg.harnesses[h.id];
        renderSettings(cfg);
      });
      foot.append(delBtn);
      body.append(foot);
    }

    row.append(body);
    el.harnessesEditor.append(row);
  }
}

function renderModelsEditor(cfg: UserConfig): void {
  el.modelsEditor.replaceChildren();
  const harnessIds = Object.keys(cfg.harnesses);

  cfg.models.forEach((m, idx) => {
    const row = document.createElement('details');
    row.className = 'accordion-row';
    row.open = openModelIds.has(m.id);
    row.addEventListener('toggle', () => {
      if (row.open) openModelIds.add(m.id);
      else openModelIds.delete(m.id);
    });

    const summary = document.createElement('summary');
    summary.className = 'accordion-summary';

    const left = document.createElement('div');
    left.className = 'accordion-left';

    const titleStack = document.createElement('div');
    titleStack.className = 'accordion-title-stack';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'accordion-title';
    titleSpan.textContent = m.label || m.id;
    const subSpan = document.createElement('span');
    subSpan.className = 'accordion-sub mono';
    subSpan.textContent = m.model;
    titleStack.append(titleSpan, subSpan);
    left.append(titleStack);

    const roleBadge = document.createElement('span');
    roleBadge.className = 'status-badge';
    roleBadge.textContent = (m.role as string) === 'review' ? 'advisor' : m.role;

    const chevron = document.createElement('span');
    chevron.className = 'accordion-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.textContent = '▸';

    const right = document.createElement('div');
    right.className = 'accordion-right';
    right.append(roleBadge, chevron);

    summary.append(left, right);
    row.append(summary);

    const body = document.createElement('div');
    body.className = 'accordion-body';

    const grid = document.createElement('div');
    grid.className = 'grid-fields';

    const addInput = (suffix: string, label: string, value: string, onChange: (v: string) => void) => {
      const f = document.createElement('div');
      f.className = 'field';
      const l = document.createElement('label');
      l.htmlFor = `m-${suffix}-${idx}`;
      l.textContent = label;
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.id = `m-${suffix}-${idx}`;
      inp.value = value;
      inp.autocapitalize = 'none';
      inp.spellcheck = false;
      inp.addEventListener('input', () => {
        onChange(inp.value);
        syncRawJson();
      });
      f.append(l, inp);
      return f;
    };

    const harnessField = document.createElement('div');
    harnessField.className = 'field';
    const hl = document.createElement('label');
    hl.htmlFor = `m-harness-${idx}`;
    hl.textContent = 'Harness';
    const hSel = document.createElement('select');
    hSel.id = `m-harness-${idx}`;
    for (const hid of harnessIds) {
      const o = document.createElement('option');
      o.value = hid;
      o.textContent = `${cfg.harnesses[hid].displayName} (${hid})`;
      hSel.append(o);
    }
    hSel.value = m.harness;
    hSel.addEventListener('change', () => {
      m.harness = hSel.value;
      syncRawJson();
    });
    harnessField.append(hl, hSel);

    const roleField = document.createElement('div');
    roleField.className = 'field';
    const rl = document.createElement('label');
    rl.htmlFor = `m-role-${idx}`;
    rl.textContent = 'Role';
    const rSel = document.createElement('select');
    rSel.id = `m-role-${idx}`;
    for (const r of ['execution', 'advisor', 'both'] as const) {
      const o = document.createElement('option');
      o.value = r;
      o.textContent = r;
      rSel.append(o);
    }
    rSel.value = (m.role as string) === 'review' ? 'advisor' : m.role;
    rSel.addEventListener('change', () => {
      m.role = rSel.value as ModelRole;
      roleBadge.textContent = m.role;
      syncRawJson();
    });
    roleField.append(rl, rSel);

    grid.append(
      addInput('id', 'Profile ID', m.id, (v) => {
        const prev = m.id;
        m.id = v.trim();
        if (openModelIds.delete(prev) && m.id) openModelIds.add(m.id);
        renderProfileSelects(cfg);
      }),
      addInput('label', 'Label', m.label, (v) => {
        m.label = v;
        titleSpan.textContent = m.label || m.id;
      }),
      harnessField,
      addInput('slug', 'Model slug', m.model, (v) => {
        m.model = v.trim();
        subSpan.textContent = m.model;
      }),
      roleField,
      addInput('efforts', 'Efforts (CSV)', (m.supportedEfforts || []).join(', '), (v) => {
        const list = parseCsv(v);
        m.supportedEfforts = list.length ? list : undefined;
      }),
      addInput('defeff', 'Default effort', m.defaultEffort || '', (v) => {
        m.defaultEffort = v.trim() || null;
      }),
      addInput('aliases', 'Aliases (CSV)', (m.aliases || []).join(', '), (v) => {
        const list = parseCsv(v);
        m.aliases = list.length ? list : undefined;
      }),
    );

    const foot = document.createElement('div');
    foot.className = 'accordion-body-footer';
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'danger-btn';
    delBtn.textContent = 'Delete profile';
    delBtn.addEventListener('click', () => {
      openModelIds.delete(m.id);
      cfg.models.splice(idx, 1);
      renderSettings(cfg);
      if (!el.discoverPanel.hidden) renderDiscoverPanel();
    });
    foot.append(delBtn);

    body.append(grid, foot);
    row.append(body);
    el.modelsEditor.append(row);
  });
}

function syncRawJson(): void {
  if (!currentConfig) return;
  el.rawJsonTextarea.value = JSON.stringify(currentConfig, null, 2);
}

function renderSettings(cfg: UserConfig): void {
  el.copyConfigPathBtn.textContent = currentConfigPath || 'config.json';
  el.cfgMaxWorkers.value = String(cfg.maxWorkers);
  el.cfgTimeout.value = String(cfg.defaultTimeoutSeconds);
  el.cfgPersistentTimeout.value = String(cfg.persistentTimeoutSeconds);
  el.cfgIdleTimeout.value = String(cfg.defaultIdleTimeoutSeconds ?? 0);
  el.cfgPersistHistory.checked = Boolean(cfg.persistHistory);
  const pol = cfg.policy || {
    advisorReviewMode: 'selective',
    advisorDefaultEffort: 'medium',
    advisorMaxProactiveEffort: 'xhigh',
    advisorUserGatedEfforts: ['max', 'ultra', 'persistent'],
    advisorMaxRetries: 1,
    skipFrontend: true,
    skipPureText: true,
    skipTrivial: true,
    enableParallel: true,
    customNotes: '',
  };
  cfg.policy = pol;
  el.polReviewMode.value = pol.advisorReviewMode;
  el.polAdvisorEffort.value = pol.advisorDefaultEffort;
  el.polAdvisorMaxEffort.value = pol.advisorMaxProactiveEffort;
  el.polGatedEfforts.value = (pol.advisorUserGatedEfforts || []).join(', ');
  el.polAdvisorRetries.value = String(pol.advisorMaxRetries ?? 1);
  el.polParallel.checked = Boolean(pol.enableParallel);
  el.polSkipFrontend.checked = Boolean(pol.skipFrontend);
  el.polSkipText.checked = Boolean(pol.skipPureText);
  el.polSkipTrivial.checked = Boolean(pol.skipTrivial);
  el.polCustomNotes.value = pol.customNotes || '';
  renderProfileSelects(cfg);
  renderHarnessesEditor(cfg);
  renderModelsEditor(cfg);
  syncRawJson();
}

async function loadSettings(): Promise<void> {
  const data = await callAppTool<{ config?: UserConfig; config_path?: string }>('app_get_config', {});
  if (data?.config) {
    currentConfig = structuredClone(data.config);
    currentConfigPath = data.config_path || '';
    renderSettings(currentConfig);
  }
}

async function runProbes(): Promise<void> {
  el.probeAllBtn.disabled = true;
  el.probeAllBtn.textContent = 'Probing...';
  try {
    const data = await callAppTool<{ probes?: ProbeResult[] }>('app_probe_harnesses', {});
    if (data?.probes) {
      probesById = new Map(data.probes.map((p) => [p.id, p]));
      if (currentConfig) renderHarnessesEditor(currentConfig);
      const okCount = data.probes.filter((p) => p.installed).length;
      showBanner(`Probed ${data.probes.length} harnesses: ${okCount} installed.`, 'info');
    }
  } finally {
    el.probeAllBtn.disabled = false;
    el.probeAllBtn.textContent = 'Probe CLIs';
  }
}

function discoveredKey(m: DiscoveredModel): string {
  return `${m.harness}\0${m.model.toLowerCase()}`;
}

function isModelAlreadyConfigured(cfg: UserConfig | null, m: DiscoveredModel): boolean {
  if (!cfg) return m.alreadyConfigured;
  const target = m.model.toLowerCase();
  return cfg.models.some((existing) => {
    if (existing.harness !== m.harness) return false;
    if (existing.model.toLowerCase() === target) return true;
    return (existing.aliases || []).some((a) => a.toLowerCase() === target);
  });
}

function filteredDiscoveredModels(): DiscoveredModel[] {
  return discoveredModels.filter((m) => {
    if (discoverHarnessFilter !== 'all' && m.harness !== discoverHarnessFilter) return false;
    if (discoverSearchQuery) {
      const hay = `${m.label} ${m.model} ${m.harness} ${m.source}`.toLowerCase();
      if (!hay.includes(discoverSearchQuery)) return false;
    }
    return true;
  });
}

function updateDiscoverImportButton(): void {
  const count = selectedDiscoveredKeys.size;
  el.discoverImportBtn.textContent = `Import (${count})`;
  el.discoverImportBtn.disabled = count === 0;
}

function renderDiscoverPanel(): void {
  const withModels = discoveredHarnesses.filter((h) => h.count > 0);
  el.discoverSummary.textContent = `Discovered ${discoveredModels.length} models`;
  el.discoverSub.textContent =
    withModels.length > 0
      ? `Across ${withModels.length} CLI harness${withModels.length === 1 ? '' : 'es'}`
      : 'No local CLI catalogs found';

  el.discoverHarnessFilters.replaceChildren();
  const makePill = (id: string, text: string) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'filter-btn';
    b.textContent = text;
    b.setAttribute('aria-pressed', String(discoverHarnessFilter === id));
    b.addEventListener('click', () => {
      discoverHarnessFilter = id;
      renderDiscoverPanel();
    });
    return b;
  };
  el.discoverHarnessFilters.append(makePill('all', `All (${discoveredModels.length})`));
  for (const h of withModels) {
    el.discoverHarnessFilters.append(makePill(h.harness, `${h.displayName} (${h.count})`));
  }

  const visible = filteredDiscoveredModels();
  el.discoverEmpty.hidden = visible.length > 0;
  el.discoverList.hidden = visible.length === 0;
  el.discoverList.replaceChildren();

  for (const m of visible) {
    const key = discoveredKey(m);
    const configured = isModelAlreadyConfigured(currentConfig, m);
    if (configured) selectedDiscoveredKeys.delete(key);

    const li = document.createElement('li');
    const row = document.createElement('label');
    row.className = 'discover-row';
    row.dataset.configured = String(configured);

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = configured || selectedDiscoveredKeys.has(key);
    cb.disabled = configured;
    cb.addEventListener('change', () => {
      if (cb.checked) selectedDiscoveredKeys.add(key);
      else selectedDiscoveredKeys.delete(key);
      updateDiscoverImportButton();
    });

    const main = document.createElement('div');
    main.className = 'discover-row-main';

    const top = document.createElement('div');
    top.className = 'discover-row-top';

    const labelSpan = document.createElement('span');
    labelSpan.className = 'discover-row-label';
    labelSpan.textContent = m.label;

    const harnessChip = document.createElement('span');
    harnessChip.className = 'status-badge';
    harnessChip.textContent = backendLabel(m.harnessType);

    top.append(labelSpan, harnessChip);

    if (configured) {
      const addedBadge = document.createElement('span');
      addedBadge.className = 'status-badge';
      addedBadge.dataset.status = 'installed';
      addedBadge.textContent = 'Added';
      top.append(addedBadge);
    }

    const slug = document.createElement('div');
    slug.className = 'discover-row-slug mono';
    slug.textContent = m.model;

    const meta = document.createElement('div');
    meta.className = 'discover-row-meta';
    if (m.supportedEfforts.length > 0) {
      const eff = document.createElement('span');
      const defSuffix = m.defaultEffort ? ` (default: ${m.defaultEffort})` : '';
      eff.textContent = `Efforts: ${m.supportedEfforts.join(', ')}${defSuffix}`;
      meta.append(eff);
    }
    const src = document.createElement('span');
    src.className = 'mono';
    src.textContent = m.source;
    meta.append(src);

    main.append(top, slug, meta);
    row.append(cb, main);
    li.append(row);
    el.discoverList.append(li);
  }

  updateDiscoverImportButton();
}

function uniqueProfileId(cfg: UserConfig, base: string): string {
  const existing = new Set(cfg.models.map((m) => m.id));
  const clean = base.trim() || 'model';
  if (!existing.has(clean)) return clean;
  let n = 2;
  while (existing.has(`${clean}-${n}`)) n += 1;
  return `${clean}-${n}`;
}

async function runModelDiscovery(): Promise<void> {
  el.discoverModelsBtn.disabled = true;
  el.discoverModelsBtnInline.disabled = true;
  el.discoverModelsBtn.textContent = 'Discovering...';
  el.discoverModelsBtnInline.textContent = 'Discovering...';
  try {
    const data = await callAppTool<ModelDiscoveryResult>('app_discover_models', {});
    if (data && Array.isArray(data.models)) {
      discoveredModels = data.models;
      discoveredHarnesses = Array.isArray(data.harnesses) ? data.harnesses : [];
      discoverHarnessFilter = 'all';
      discoverSearchQuery = '';
      el.discoverSearch.value = '';
      selectedDiscoveredKeys.clear();
      el.discoverPanel.hidden = false;
      renderDiscoverPanel();
      el.discoverPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      const newCount = discoveredModels.filter((m) => !isModelAlreadyConfigured(currentConfig, m)).length;
      showBanner(`Discovered ${discoveredModels.length} models (${newCount} new).`, 'info');
    }
  } finally {
    el.discoverModelsBtn.disabled = false;
    el.discoverModelsBtnInline.disabled = false;
    el.discoverModelsBtn.textContent = 'Discover';
    el.discoverModelsBtnInline.textContent = 'Discover';
  }
}

function importSelectedDiscoveredModels(): void {
  if (!currentConfig || selectedDiscoveredKeys.size === 0) return;
  let imported = 0;
  const disabledHarnesses = new Set<string>();

  for (const m of discoveredModels) {
    const key = discoveredKey(m);
    if (!selectedDiscoveredKeys.has(key)) continue;
    if (isModelAlreadyConfigured(currentConfig, m)) continue;

    const id = uniqueProfileId(currentConfig, m.suggestedId);
    const profile: ModelProfile = {
      id,
      label: m.label,
      harness: m.harness,
      model: m.model,
      role: 'both',
    };
    if (m.supportedEfforts.length > 0) {
      profile.supportedEfforts = [...m.supportedEfforts];
    }
    if (m.defaultEffort) {
      profile.defaultEffort = m.defaultEffort;
    }
    currentConfig.models.push(profile);
    imported += 1;

    const h = currentConfig.harnesses[m.harness];
    if (h && !h.enabled) {
      disabledHarnesses.add(h.displayName || h.id);
    }
  }

  selectedDiscoveredKeys.clear();
  if (imported > 0) {
    renderSettings(currentConfig);
    renderDiscoverPanel();
    const hint =
      disabledHarnesses.size > 0
        ? ` Enable ${[...disabledHarnesses].join(', ')} and click Save.`
        : ' Click Save to apply.';
    showBanner(`Imported ${imported} profile${imported === 1 ? '' : 's'}.${hint}`, 'success');
  }
}

async function saveConfig(cfg: UserConfig): Promise<void> {
  el.saveConfigBtn.disabled = true;
  try {
    const saved = await callAppTool<{ ok?: boolean; config?: UserConfig; config_path?: string }>('app_save_config', {
      config: cfg,
    });
    if (saved?.ok && saved.config) {
      currentConfig = structuredClone(saved.config);
      currentConfigPath = saved.config_path || currentConfigPath;
      renderSettings(currentConfig);
      showBanner('Settings saved.', 'success');
    }
  } finally {
    el.saveConfigBtn.disabled = false;
  }
}

/* ==================== Event Wiring ==================== */

document.addEventListener('click', (e) => {
  const target = e.target as Node | null;
  if (el.moreActionsMenu.open && target && !el.moreActionsMenu.contains(target)) {
    el.moreActionsMenu.open = false;
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    el.moreActionsMenu.open = false;
  }
});

el.tabWorkers.addEventListener('click', () => switchTab('workers'));
el.tabSettings.addEventListener('click', () => switchTab('settings'));

for (const tab of [el.tabWorkers, el.tabSettings]) {
  tab.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = activeTab === 'workers' ? 'settings' : 'workers';
      switchTab(next);
      (next === 'workers' ? el.tabWorkers : el.tabSettings).focus();
    }
  });
}

el.jobSearch.addEventListener('input', () => {
  searchQuery = el.jobSearch.value.trim().toLowerCase();
  renderJobList();
});

for (const btn of document.querySelectorAll<HTMLButtonElement>('.sidebar .filter-btn')) {
  btn.addEventListener('click', () => {
    filterMode = (btn.dataset.filter as FilterMode) || 'all';
    for (const s of document.querySelectorAll<HTMLButtonElement>('.sidebar .filter-btn')) {
      s.setAttribute('aria-pressed', String(s === btn));
    }
    renderJobList();
  });
}

el.promptExpandBtn.addEventListener('click', () => {
  promptExpanded = !promptExpanded;
  el.detailPromptText.classList.toggle('clamped', !promptExpanded);
  el.promptExpandBtn.textContent = promptExpanded ? 'Show less' : 'Show more';
});

el.timelinePane.addEventListener('scroll', () => {
  autoFollow = isNearBottom(el.timelinePane);
  if (autoFollow) el.jumpBottomBtn.hidden = true;
});

el.jumpBottomBtn.addEventListener('click', scrollToBottom);
el.refreshBtn.addEventListener('click', () => {
  if (activeTab === 'settings') void loadSettings();
  else void refreshAll();
});

el.clearBtn.addEventListener('click', async () => {
  await callAppTool('app_clear_finished', {});
  announce('Cleared finished sessions');
  await refreshAll();
});

el.cancelBtn.addEventListener('click', async () => {
  if (!selectedJobId) return;
  el.cancelBtn.disabled = true;
  await callAppTool('app_cancel_job', { job_id: selectedJobId });
  announce('Cancellation requested');
  await refreshAll();
});

async function copyText(text: string, btn: HTMLButtonElement, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    const prev = btn.textContent;
    btn.textContent = 'Copied';
    announce(`${label} copied`);
    window.setTimeout(() => {
      btn.textContent = prev;
    }, 1200);
  } catch {
    announce(`Could not copy ${label}`);
  }
}

el.copySessionBtn.addEventListener('click', () => {
  const sid = el.copySessionBtn.dataset.sessionId;
  if (sid) void copyText(sid, el.copySessionBtn, 'Session ID');
  el.moreActionsMenu.open = false;
});

el.copyOutputBtn.addEventListener('click', () => {
  const text = selectedDetail?.final_output || selectedDetail?.error || '';
  if (text) void copyText(text, el.copyOutputBtn, 'Output');
});

el.exportMdBtn.addEventListener('click', () => {
  if (!selectedDetail) return;
  const lines = [
    `# Worker: ${selectedDetail.label || selectedDetail.job_id}`,
    `- Status: ${selectedDetail.status}`,
    `- Harness: ${selectedDetail.backend} (${selectedDetail.model})`,
    `- Effort: ${selectedDetail.reasoning_effort || 'default'}`,
    selectedDetail.session_id ? `- Session ID: ${selectedDetail.session_id}` : '',
    '',
    '## Prompt',
    selectedDetail.prompt || selectedDetail.prompt_preview || '',
    '',
    '## Output',
    selectedDetail.final_output || selectedDetail.error || '(none)',
  ].filter(Boolean);
  void copyText(lines.join('\n'), el.exportMdBtn, 'Markdown transcript');
  el.moreActionsMenu.open = false;
});

el.sendChatBtn.addEventListener('click', async () => {
  if (!selectedDetail || !canSendChat) return;
  el.moreActionsMenu.open = false;
  const summary = `Worker ${selectedDetail.label || selectedDetail.job_id} (${selectedDetail.model}, status=${selectedDetail.status}${selectedDetail.session_id ? `, session_id=${selectedDetail.session_id}` : ''}):\n\n${(selectedDetail.final_output || selectedDetail.error || '').slice(0, 3000)}`;
  try {
    await app.sendMessage({ role: 'user', content: [{ type: 'text', text: summary }] });
    announce('Sent worker summary to conversation');
  } catch {
    announce('Could not send message to conversation');
  }
});

el.wtDiffBtn.addEventListener('click', async () => {
  if (!selectedJobId) return;
  el.wtDiffBtn.disabled = true;
  try {
    const res = await callAppTool<{ status?: string; diff_stat?: string; diff?: string }>('app_worktree_action', {
      job_id: selectedJobId,
      action: 'diff',
    });
    if (res) {
      el.wtDiffPre.textContent = [res.status, res.diff_stat, res.diff].filter(Boolean).join('\n\n') || '(Working tree clean)';
      el.wtDiffDetails.hidden = false;
      el.wtDiffDetails.open = true;
    }
  } finally {
    el.wtDiffBtn.disabled = false;
  }
});

el.wtApplyBtn.addEventListener('click', async () => {
  if (!selectedJobId) return;
  el.wtApplyBtn.disabled = true;
  el.wtApplyBtn.textContent = 'Applying...';
  try {
    const raw = await app.callServerTool({
      name: 'app_worktree_action',
      arguments: { job_id: selectedJobId, action: 'apply' },
    });
    if (raw?.isError) {
      const errBlock = raw.content?.find((b) => b.type === 'text');
      const msg = errBlock && 'text' in errBlock ? String(errBlock.text) : 'Apply failed (conflict detected).';
      el.wtDiffPre.textContent = `Apply aborted (workspace untouched):\n\n${msg}`;
      el.wtDiffDetails.hidden = false;
      el.wtDiffDetails.open = true;
      announce('Worktree apply failed due to conflict');
      return;
    }
    const res = (raw?.structuredContent as {
      applied?: boolean;
      target?: string;
      files_changed?: string[];
      untracked_copied?: string[];
      message?: string;
    } | undefined) ?? {};
    const lines = [
      res.applied
        ? `Applied cleanly to: ${res.target || 'main workspace'}`
        : (res.message || 'Worktree has no changes to apply.'),
    ];
    if (res.files_changed?.length) {
      lines.push(`\nModified files (${res.files_changed.length}):\n` + res.files_changed.map((f) => `  - ${f}`).join('\n'));
    }
    if (res.untracked_copied?.length) {
      lines.push(`\nNew files copied (${res.untracked_copied.length}):\n` + res.untracked_copied.map((f) => `  + ${f}`).join('\n'));
    }
    el.wtDiffPre.textContent = lines.join('\n');
    el.wtDiffDetails.hidden = false;
    el.wtDiffDetails.open = true;
    announce(res.applied ? 'Worktree changes applied cleanly' : 'No worktree changes to apply');
    await refreshAll();
  } finally {
    el.wtApplyBtn.textContent = 'Apply';
    el.wtApplyBtn.disabled = Boolean(selectedDetail && (selectedDetail.status === 'running' || selectedDetail.status === 'queued'));
  }
});

el.wtRemoveBtn.addEventListener('click', async () => {
  if (!selectedJobId) return;
  el.wtRemoveBtn.disabled = true;
  try {
    await callAppTool('app_worktree_action', { job_id: selectedJobId, action: 'remove' });
    el.wtDiffDetails.hidden = true;
    announce('Worktree discarded');
    await refreshAll();
  } finally {
    el.wtRemoveBtn.disabled = false;
  }
});

function showSteerFeedback(msg: string, tone: 'info' | 'success' | 'error' = 'info'): void {
  el.steerFeedback.textContent = msg;
  el.steerFeedback.dataset.tone = tone;
  el.steerFeedback.hidden = !msg;
  if (msg) el.steerLinksRow.hidden = false;
  announce(msg);
}

function renderSteerBar(job: JobDetail): void {
  const isActive = job.status === 'running' || job.status === 'queued';
  const canResume = Boolean(job.session_id);
  const queued = job.pending_followups ?? 0;
  const hasFrom = Boolean(job.steered_from_job_id);
  const hasTo = Boolean(job.steered_to_job_id);
  const showComposer = isActive || canResume;
  el.steerBar.hidden = !showComposer && !hasFrom && !hasTo;
  el.steerForm.hidden = !showComposer;

  el.steerQueuedPill.hidden = queued <= 0;
  if (queued > 0) {
    el.steerQueuedPill.textContent = `${queued} queued`;
  }

  el.steerFromBtn.hidden = !hasFrom;
  if (job.steered_from_job_id) {
    el.steerFromBtn.textContent = `← ${job.steered_from_job_id}`;
    el.steerFromBtn.dataset.targetJobId = job.steered_from_job_id;
  }

  el.steerToBtn.hidden = !hasTo;
  if (job.steered_to_job_id) {
    el.steerToBtn.textContent = `${job.steered_to_job_id} →`;
    el.steerToBtn.dataset.targetJobId = job.steered_to_job_id;
  }

  const hasMeta = queued > 0 || hasFrom || hasTo || !el.steerFeedback.hidden;
  el.steerLinksRow.hidden = !hasMeta;

  if (isActive) {
    el.steerInput.placeholder = 'Queue follow-up or interrupt...';
    el.steerFollowupBtn.textContent = 'Queue';
    el.steerInterruptBtn.hidden = false;
    const waitingSession = job.status === 'running' && !job.session_id;
    el.steerInterruptBtn.disabled = waitingSession;
    el.steerInterruptBtn.title = waitingSession
      ? 'Waiting for worker to emit session_id before interrupt-resume'
      : 'Stop current turn and immediately resume with this instruction';
  } else if (canResume) {
    el.steerInput.placeholder = 'Follow up with this worker...';
    el.steerFollowupBtn.textContent = 'Send';
    el.steerInterruptBtn.hidden = true;
  }
}

async function submitSteer(mode: 'followup' | 'interrupt'): Promise<void> {
  if (!selectedJobId || !selectedDetail) return;
  const prompt = el.steerInput.value.trim();
  if (!prompt) {
    showSteerFeedback('Enter a message first.', 'error');
    el.steerInput.focus();
    return;
  }
  el.steerFollowupBtn.disabled = true;
  el.steerInterruptBtn.disabled = true;
  try {
    const raw = await app.callServerTool({
      name: 'app_steer_job',
      arguments: {
        job_id: selectedJobId,
        prompt,
        mode,
      },
    });
    if (raw?.isError) {
      const errBlock = raw.content?.find((b) => b.type === 'text');
      const msg = errBlock && 'text' in errBlock ? String(errBlock.text) : 'Steer failed.';
      showSteerFeedback(msg, 'error');
      return;
    }
    const data = (raw?.structuredContent as { status?: string; job_id?: string; queued_count?: number } | undefined) ?? {};
    el.steerInput.value = '';
    if (data.status === 'queued_followup') {
      await refreshAll();
      showSteerFeedback(`Queued (#${data.queued_count ?? 1}).`, 'success');
    } else if (data.status === 'started' && data.job_id) {
      await refreshAll();
      await selectJob(data.job_id);
      showSteerFeedback(`Continued in ${data.job_id}.`, 'success');
    } else {
      await refreshAll();
    }
  } catch (err) {
    showSteerFeedback(String(err), 'error');
  } finally {
    el.steerFollowupBtn.disabled = false;
    if (selectedDetail) renderSteerBar(selectedDetail);
  }
}

el.steerInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (e.isComposing || e.keyCode === 229) return;
    el.steerForm.requestSubmit();
  }
});

el.steerForm.addEventListener('submit', (e) => {
  e.preventDefault();
  void submitSteer('followup');
});

el.steerInterruptBtn.addEventListener('click', () => {
  void submitSteer('interrupt');
});

el.steerFromBtn.addEventListener('click', () => {
  const id = el.steerFromBtn.dataset.targetJobId;
  if (id) void selectJob(id);
});

el.steerToBtn.addEventListener('click', () => {
  const id = el.steerToBtn.dataset.targetJobId;
  if (id) void selectJob(id);
});

el.copyConfigPathBtn.addEventListener('click', () => {
  if (currentConfigPath) void copyText(currentConfigPath, el.copyConfigPathBtn, 'Config path');
});

el.probeAllBtn.addEventListener('click', () => {
  void runProbes();
});

el.discoverModelsBtn.addEventListener('click', () => {
  void runModelDiscovery();
});

el.discoverModelsBtnInline.addEventListener('click', () => {
  void runModelDiscovery();
});

el.discoverCloseBtn.addEventListener('click', () => {
  el.discoverPanel.hidden = true;
});

el.discoverSearch.addEventListener('input', () => {
  discoverSearchQuery = el.discoverSearch.value.trim().toLowerCase();
  renderDiscoverPanel();
});

el.discoverSelectNewBtn.addEventListener('click', () => {
  for (const m of filteredDiscoveredModels()) {
    if (!isModelAlreadyConfigured(currentConfig, m)) {
      selectedDiscoveredKeys.add(discoveredKey(m));
    }
  }
  renderDiscoverPanel();
});

el.discoverClearSelBtn.addEventListener('click', () => {
  selectedDiscoveredKeys.clear();
  renderDiscoverPanel();
});

el.discoverImportBtn.addEventListener('click', () => {
  importSelectedDiscoveredModels();
});

el.resetConfigBtn.addEventListener('click', async () => {
  const res = await callAppTool<{ ok?: boolean; config?: UserConfig; config_path?: string }>('app_reset_config', {});
  if (res?.config) {
    currentConfig = structuredClone(res.config);
    currentConfigPath = res.config_path || currentConfigPath;
    openHarnessIds.clear();
    openModelIds.clear();
    renderSettings(currentConfig);
    showBanner('Reset to defaults.', 'success');
  }
});

el.addHarnessBtn.addEventListener('click', () => {
  if (!currentConfig) return;
  const idx = Object.keys(currentConfig.harnesses).length + 1;
  const id = `custom-${idx}`;
  currentConfig.harnesses[id] = {
    id,
    type: 'custom',
    displayName: `Custom CLI ${idx}`,
    enabled: true,
    command: '',
    argsTemplate: ['--model', '{{model}}'],
    promptMode: 'stdin',
    outputMode: 'text',
  };
  openHarnessIds.add(id);
  renderSettings(currentConfig);
});

el.addModelBtn.addEventListener('click', () => {
  if (!currentConfig) return;
  const firstHarness = Object.keys(currentConfig.harnesses)[0] || 'pi';
  const idx = currentConfig.models.length + 1;
  const id = uniqueProfileId(currentConfig, `model-${idx}`);
  currentConfig.models.push({
    id,
    label: `Custom Model ${idx}`,
    harness: firstHarness,
    model: 'model-slug',
    role: 'both',
    supportedEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  });
  openModelIds.add(id);
  renderSettings(currentConfig);
});

el.settingsForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!currentConfig) return;
  currentConfig.maxWorkers = Math.max(1, Math.min(32, Number(el.cfgMaxWorkers.value) || 10));
  currentConfig.defaultTimeoutSeconds = Math.max(10, Number(el.cfgTimeout.value) || 600);
  currentConfig.persistentTimeoutSeconds = Math.max(60, Number(el.cfgPersistentTimeout.value) || 3600);
  currentConfig.defaultIdleTimeoutSeconds = Math.max(0, Math.min(86400, Number(el.cfgIdleTimeout.value) || 0));
  currentConfig.defaultExecutionProfile = el.cfgDefaultExec.value;
  currentConfig.defaultAdvisorProfile = el.cfgDefaultAdvisor.value;
  currentConfig.fallbackExecutionProfile = el.cfgFallbackExec.value || undefined;
  currentConfig.fallbackAdvisorProfile = el.cfgFallbackAdvisor.value || undefined;
  currentConfig.persistHistory = el.cfgPersistHistory.checked;
  currentConfig.policy = {
    advisorReviewMode: (el.polReviewMode.value as AdvisorReviewMode) || 'selective',
    advisorDefaultEffort: el.polAdvisorEffort.value || 'medium',
    advisorMaxProactiveEffort: el.polAdvisorMaxEffort.value || 'xhigh',
    advisorUserGatedEfforts: parseCsv(el.polGatedEfforts.value),
    advisorMaxRetries: Math.max(0, Math.min(3, Number(el.polAdvisorRetries.value) || 0)),
    enableParallel: el.polParallel.checked,
    skipFrontend: el.polSkipFrontend.checked,
    skipPureText: el.polSkipText.checked,
    skipTrivial: el.polSkipTrivial.checked,
    customNotes: el.polCustomNotes.value.trim() || undefined,
  };
  void saveConfig(currentConfig);
});

el.applyRawJsonBtn.addEventListener('click', () => {
  try {
    const parsed = JSON.parse(el.rawJsonTextarea.value) as UserConfig;
    void saveConfig(parsed);
  } catch (err) {
    showBanner(`Invalid JSON: ${err}`, 'error');
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void refreshAll();
});

app.ontoolresult = (result) => {
  const sc = result?.structuredContent as { jobs?: JobSummary[] } | undefined;
  if (sc?.jobs) {
    applyJobList(sc.jobs);
    if (selectedJobId) void refreshSelectedJob();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init(): Promise<void> {
  await app.connect();
  const caps = app.getHostCapabilities();
  canSendChat = Boolean(caps?.message);
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  await refreshAll();
}

void init();
