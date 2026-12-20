import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { summarizeCommandStep } from './command-summary.ts';

type JobStatus = 'queued' | 'running' | 'done' | 'error' | 'cancelled';

interface StreamEvent {
  seq: number;
  ts_ms: number;
  kind: string;
  title?: string;
  text: string;
}

interface JobData {
  job_id: string;
  label?: string | null;
  backend?: string;
  harness_id?: string;
  model?: string;
  reasoning_effort?: string | null;
  status: JobStatus;
  started_at_ms?: number;
  finished_at_ms?: number | null;
  elapsed_seconds?: number;
  event_count?: number;
  last_activity?: string;
  prompt?: string;
  prompt_preview?: string;
  final_output?: string | null;
  error?: string | null;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const POLL_MS = 850;

const PASSTHROUGH_SCHEMA = {
  safeParse: (data: unknown) => ({ success: true as const, data }),
  safeParseAsync: async (data: unknown) => ({ success: true as const, data }),
} as never;

const app = new App({ name: 'Worker Card', version: '0.7.0' }, {}, { autoResize: true });

const cardRoot = document.getElementById('card-root') as HTMLDivElement;
const cardEl = document.getElementById('worker-card') as HTMLDivElement;
const statusIconEl = document.getElementById('status-icon') as HTMLSpanElement;
const titleEl = document.getElementById('card-title') as HTMLSpanElement;
const modelEl = document.getElementById('card-model') as HTMLSpanElement;
const subEl = document.getElementById('card-sub') as HTMLDivElement;
const stopBtn = document.getElementById('stop-btn') as HTMLButtonElement;
const drawerEl = document.getElementById('inline-drawer') as HTMLDivElement;
const drawerMetaEl = document.getElementById('drawer-meta') as HTMLSpanElement;
const drawerCloseBtn = document.getElementById('drawer-close-btn') as HTMLButtonElement;
const drawerStepsEl = document.getElementById('drawer-steps') as HTMLUListElement;
const drawerOutputEl = document.getElementById('drawer-output') as HTMLPreElement;

let currentJobId: string | null = null;
let currentJob: JobData | null = null;
let inputHint: { label?: string; prompt?: string; model?: string } = {};
let events: StreamEvent[] = [];
let nextSeq = 0;
let pollTimer: number | null = null;
let elapsedTimer: number | null = null;
let lastStatusIconState = '';
let lastReportedHeight = 0;
let inlineExpanded = false;
let latestLivePhrase = '';

function isActive(status?: JobStatus): boolean {
  return status === 'queued' || status === 'running';
}

function syncHostTheme(theme: 'light' | 'dark'): void {
  applyDocumentTheme(theme);
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

function reportSize(): void {
  const height = Math.ceil(cardRoot.getBoundingClientRect().height);
  if (height > 0 && height !== lastReportedHeight) {
    lastReportedHeight = height;
    void app.sendSizeChanged({ height }).catch(() => {
      // Ignore if host has not completed handshake yet.
    });
  }
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

function formatElapsedForJob(job: JobData): string {
  if (isActive(job.status) && typeof job.started_at_ms === 'number' && job.started_at_ms > 0) {
    return formatDuration((Date.now() - job.started_at_ms) / 1000);
  }
  return formatDuration(job.elapsed_seconds ?? 0);
}

function humanizeTitle(raw: string): string {
  const cleaned = raw
    .replace(/^\[Attached Context Files[\s\S]*?\]\s*/i, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) || '';
  if (!cleaned) return 'Worker task';
  if (/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/i.test(cleaned)) {
    const words = cleaned.split(/[-_]+/).filter(Boolean);
    if (words.length > 0) {
      return words
        .map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
        .join(' ');
    }
  }
  return cleaned.length > 72 ? `${cleaned.slice(0, 71)}…` : cleaned;
}

function shortModelLabel(model?: string, backend?: string): string {
  const raw = (model || '').trim();
  if (!raw) return backend ? backend.toUpperCase() : '';
  const tail = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
  const known: Record<string, string> = {
    'deepseek-flash': 'DeepSeek Flash',
    'gpt-6.3-astra': 'GPT-6.3 Astra',
    'gpt-6.2-sol': 'GPT-6.2 Sol',
    'gpt-6.2-astra': 'GPT-6.2 Astra',
  };
  const key = tail.toLowerCase();
  if (known[key]) return known[key];
  return tail.length > 22 ? `${tail.slice(0, 21)}…` : tail;
}

function createSvg(width: number, height: number, className = ''): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  if (className) svg.setAttribute('class', className);
  return svg;
}

function setStatusIcon(state: JobStatus | 'pending'): void {
  if (lastStatusIconState === state) return;
  lastStatusIconState = state;
  statusIconEl.dataset.state = state;
  statusIconEl.replaceChildren();

  if (state === 'queued' || state === 'running' || state === 'pending') {
    const svg = createSvg(14, 14, 'card-spinner');
    const track = document.createElementNS(SVG_NS, 'circle');
    track.setAttribute('cx', '8');
    track.setAttribute('cy', '8');
    track.setAttribute('r', '5.5');
    track.setAttribute('stroke', 'currentColor');
    track.setAttribute('stroke-width', '1.6');
    track.setAttribute('opacity', '0.24');
    const arc = document.createElementNS(SVG_NS, 'path');
    arc.setAttribute('d', 'M8 2.5A5.5 5.5 0 0 1 13.5 8');
    arc.setAttribute('stroke', 'currentColor');
    arc.setAttribute('stroke-width', '1.7');
    arc.setAttribute('stroke-linecap', 'round');
    svg.append(track, arc);
    statusIconEl.append(svg);
    return;
  }

  if (state === 'done') {
    const svg = createSvg(15, 15);
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('cx', '8');
    circle.setAttribute('cy', '8');
    circle.setAttribute('r', '6');
    circle.setAttribute('stroke', 'currentColor');
    circle.setAttribute('stroke-width', '1.4');
    const check = document.createElementNS(SVG_NS, 'path');
    check.setAttribute('d', 'M5.4 8.2l1.8 1.8 3.6-3.8');
    check.setAttribute('stroke', 'currentColor');
    check.setAttribute('stroke-width', '1.5');
    check.setAttribute('stroke-linecap', 'round');
    check.setAttribute('stroke-linejoin', 'round');
    svg.append(circle, check);
    statusIconEl.append(svg);
    return;
  }

  if (state === 'error') {
    const svg = createSvg(15, 15);
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('cx', '8');
    circle.setAttribute('cy', '8');
    circle.setAttribute('r', '6');
    circle.setAttribute('stroke', 'currentColor');
    circle.setAttribute('stroke-width', '1.4');
    const x1 = document.createElementNS(SVG_NS, 'path');
    x1.setAttribute('d', 'M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4');
    x1.setAttribute('stroke', 'currentColor');
    x1.setAttribute('stroke-width', '1.5');
    x1.setAttribute('stroke-linecap', 'round');
    svg.append(circle, x1);
    statusIconEl.append(svg);
    return;
  }

  // cancelled
  const svg = createSvg(15, 15);
  const circle = document.createElementNS(SVG_NS, 'circle');
  circle.setAttribute('cx', '8');
  circle.setAttribute('cy', '8');
  circle.setAttribute('r', '6');
  circle.setAttribute('stroke', 'currentColor');
  circle.setAttribute('stroke-width', '1.4');
  const slash = document.createElementNS(SVG_NS, 'path');
  slash.setAttribute('d', 'M4.2 4.2l7.6 7.6');
  slash.setAttribute('stroke', 'currentColor');
  slash.setAttribute('stroke-width', '1.4');
  slash.setAttribute('stroke-linecap', 'round');
  svg.append(circle, slash);
  statusIconEl.append(svg);
}

function basename(filePath: string): string {
  const clean = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx === -1 ? clean : clean.slice(idx + 1);
}

function summarizeToolEvent(ev: StreamEvent, live: boolean): string | null {
  if (ev.kind !== 'tool_call') return null;
  const rawTitle = (ev.title || '').replace(/^Tool call:\s*/i, '').trim();
  const lower = rawTitle.toLowerCase();
  const text = (ev.text || '').trim();

  let parsed: Record<string, unknown> | null = null;
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
      }
    } catch {
      // Partial/clipped JSON; fall through to regex extraction.
    }
  }

  const pickStr = (keys: string[]): string => {
    if (parsed) {
      for (const k of keys) {
        const v = parsed[k];
        if (typeof v === 'string' && v.trim()) return v.trim();
      }
    }
    for (const k of keys) {
      const m = text.match(new RegExp(`"${k}"\\s*:\\s*"([^"\\\\]{1,260})"`));
      if (m?.[1]?.trim()) return m[1].trim();
    }
    return '';
  };

  const isShell =
    lower === 'bash' ||
    lower === 'shell' ||
    lower === 'exec_command' ||
    lower === 'run_command' ||
    lower === 'command' ||
    lower === 'terminal' ||
    lower === 'powershell';

  if (isShell) {
    const cmd = pickStr(['command', 'cmd', 'commandLine', 'script']) || (text.startsWith('{') ? '' : text);
    const nativeSummary = pickStr(['toolSummary', 'toolAction', 'description', 'summary', 'title']);
    if (cmd || nativeSummary) {
      const sum = summarizeCommandStep(cmd, { nativeSummary: nativeSummary || undefined });
      if (live && sum.livePhrase) return sum.livePhrase;
      if (sum.fileName) {
        const verb =
          sum.kind === 'edit' ? (live ? 'Editing' : 'Edited')
            : sum.kind === 'search' ? (live ? 'Searching' : 'Searched')
              : sum.kind === 'list' ? (live ? 'Listing' : 'Listed')
                : (live ? 'Analyzing' : 'Analyzed');
        return `${verb} ${sum.fileName}`;
      }
      const verb =
        sum.kind === 'search' ? (live ? 'Searching' : 'Searched')
          : sum.kind === 'list' ? (live ? 'Listing' : 'Listed')
            : sum.kind === 'read' ? (live ? 'Analyzing' : 'Analyzed')
              : (live ? 'Running' : 'Ran');
      return sum.summary ? `${verb} ${sum.summary}` : verb;
    }
    return live ? 'Running command…' : 'Ran command';
  }

  const filePath = pickStr(['path', 'file_path', 'filePath', 'target_file', 'TargetFile', 'file']);
  if (lower.includes('read') || lower.includes('view')) {
    const name = filePath ? basename(filePath) : '';
    return name ? `${live ? 'Analyzing' : 'Analyzed'} ${name}` : (live ? 'Analyzing files…' : 'Analyzed files');
  }
  if (lower.includes('edit') || lower.includes('write') || lower.includes('patch') || lower.includes('replace')) {
    const name = filePath ? basename(filePath) : '';
    return name ? `${live ? 'Editing' : 'Edited'} ${name}` : (live ? 'Editing files…' : 'Edited files');
  }
  if (lower.includes('grep') || lower.includes('search') || lower.includes('find') || lower.includes('glob')) {
    const pat = pickStr(['pattern', 'query', 'glob']);
    return pat ? `${live ? 'Searching' : 'Searched'} ${pat}` : (live ? 'Searching workspace…' : 'Searched workspace');
  }
  if (lower === 'ls' || lower.includes('list')) {
    const name = filePath ? basename(filePath) : '';
    return name ? `${live ? 'Listing' : 'Listed'} ${name}` : (live ? 'Listing files…' : 'Listed files');
  }

  return rawTitle ? `${live ? 'Running' : 'Ran'} ${rawTitle}` : null;
}

function cleanFallbackActivity(raw?: string): string {
  const text = (raw || '').trim();
  if (!text) return 'Working…';
  if (/^Thinking:/i.test(text)) return 'Working…';
  if (/^Queued:/i.test(text)) return 'Queued…';
  if (/^Tool call:\s*/i.test(text)) return text.replace(/^Tool call:\s*/i, 'Running ');
  return text.length > 90 ? `${text.slice(0, 89)}…` : text;
}

function computeLatestActivity(): string {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev.kind === 'tool_call') {
      const s = summarizeToolEvent(ev, true);
      if (s) return s;
    }
    if (ev.kind === 'message' && ev.text.trim()) {
      const firstLine = ev.text.trim().split(/\r?\n/)[0].trim();
      if (firstLine) return firstLine.length > 84 ? `${firstLine.slice(0, 83)}…` : firstLine;
    }
  }
  return cleanFallbackActivity(currentJob?.last_activity);
}

function countToolSteps(): number {
  let count = 0;
  for (const ev of events) {
    if (ev.kind === 'tool_call') count += 1;
  }
  return count;
}

function updateSubtitleOnly(): void {
  if (!currentJob) {
    subEl.textContent = 'Starting…';
    return;
  }
  const status = currentJob.status;
  const elapsed = formatElapsedForJob(currentJob);
  if (status === 'queued') {
    subEl.textContent = `Queued · ${elapsed}`;
    return;
  }
  if (status === 'running') {
    const phrase = latestLivePhrase || 'Working…';
    subEl.textContent = `${phrase} · ${elapsed}`;
    return;
  }
  if (status === 'done') {
    const steps = countToolSteps();
    subEl.textContent =
      steps > 0 ? `Worked for ${elapsed} · ${steps} step${steps === 1 ? '' : 's'}` : `Worked for ${elapsed}`;
    return;
  }
  if (status === 'cancelled') {
    subEl.textContent = `Cancelled · ${elapsed}`;
    return;
  }
  const err = (currentJob.error || currentJob.last_activity || 'Failed').trim().split(/\r?\n/)[0];
  subEl.textContent = err.length > 90 ? `${err.slice(0, 89)}…` : err;
}

function renderDrawer(): void {
  if (!inlineExpanded || !currentJob) {
    drawerEl.hidden = true;
    reportSize();
    return;
  }
  drawerEl.hidden = false;
  const metaParts = [
    currentJob.backend || currentJob.harness_id || '',
    currentJob.model || '',
    currentJob.reasoning_effort || '',
    formatElapsedForJob(currentJob),
  ].filter(Boolean);
  drawerMetaEl.textContent = metaParts.join(' · ');

  drawerStepsEl.replaceChildren();
  const summaries: string[] = [];
  for (const ev of events) {
    if (ev.kind === 'tool_call') {
      const s = summarizeToolEvent(ev, false);
      if (s) summaries.push(s);
    }
  }
  const recent = summaries.slice(-12);
  if (recent.length === 0) {
    const li = document.createElement('li');
    li.className = 'drawer-step';
    li.textContent = isActive(currentJob.status) ? 'Working…' : 'No tool steps recorded.';
    drawerStepsEl.append(li);
  } else {
    for (const line of recent) {
      const li = document.createElement('li');
      li.className = 'drawer-step';
      li.textContent = line;
      drawerStepsEl.append(li);
    }
  }

  const output = (currentJob.final_output || currentJob.error || '').trim();
  if (output) {
    drawerOutputEl.hidden = false;
    drawerOutputEl.textContent = output.length > 1600 ? `${output.slice(0, 1600)}…` : output;
  } else {
    drawerOutputEl.hidden = true;
    drawerOutputEl.textContent = '';
  }

  reportSize();
}

function renderCard(): void {
  const job = currentJob;
  const status: JobStatus | 'pending' = job?.status ?? 'pending';
  const running = job ? isActive(job.status) : true;

  cardEl.dataset.status = status;
  cardEl.dataset.running = String(running);
  setStatusIcon(status);

  const rawTitle =
    job?.label ||
    inputHint.label ||
    job?.prompt_preview ||
    job?.prompt ||
    inputHint.prompt ||
    'Worker task';
  const title = humanizeTitle(rawTitle);
  titleEl.textContent = title;
  titleEl.title = title;

  const modelText = shortModelLabel(job?.model || inputHint.model, job?.backend || job?.harness_id);
  modelEl.textContent = modelText;
  modelEl.hidden = !modelText;

  stopBtn.hidden = !running || !currentJobId;
  latestLivePhrase = computeLatestActivity();
  updateSubtitleOnly();

  if (inlineExpanded) {
    renderDrawer();
  } else {
    drawerEl.hidden = true;
    reportSize();
  }
}

function stopPolling(): void {
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (elapsedTimer !== null) {
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
}

function ensureElapsedTicker(): void {
  if (elapsedTimer !== null) return;
  elapsedTimer = window.setInterval(() => {
    if (!currentJob || !isActive(currentJob.status)) {
      if (elapsedTimer !== null) {
        clearInterval(elapsedTimer);
        elapsedTimer = null;
      }
      return;
    }
    updateSubtitleOnly();
  }, 1000);
}

async function pollJobOnce(): Promise<void> {
  if (!currentJobId) return;
  try {
    const res = await app.callServerTool({
      name: 'app_get_job',
      arguments: { job_id: currentJobId, since_seq: nextSeq },
    });
    const sc = res?.structuredContent as
      | { job?: JobData; events?: StreamEvent[]; next_seq?: number }
      | undefined;
    if (sc?.job) {
      currentJob = sc.job;
    }
    if (Array.isArray(sc?.events) && sc.events.length > 0) {
      events.push(...sc.events);
      if (events.length > 400) events = events.slice(-400);
    }
    if (typeof sc?.next_seq === 'number' && sc.next_seq >= nextSeq) {
      nextSeq = sc.next_seq;
    }
    renderCard();
  } catch {
    // Keep last known state on transient poll error.
  }

  if (currentJob && !isActive(currentJob.status)) {
    stopPolling();
    return;
  }
  pollTimer = window.setTimeout(() => {
    void pollJobOnce();
  }, POLL_MS);
}

function startTrackingJob(jobId: string, initialJob?: JobData): void {
  const isNewJob = currentJobId !== jobId;
  currentJobId = jobId;
  if (isNewJob) {
    events = [];
    nextSeq = 0;
  }
  if (initialJob) {
    currentJob = initialJob;
  }
  renderCard();

  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (!currentJob || isActive(currentJob.status)) {
    ensureElapsedTicker();
  }
  void pollJobOnce();
}

async function openInMonitorOrExpand(): Promise<void> {
  if (!currentJobId) return;
  try {
    await app.callServerTool({
      name: 'app_select_job',
      arguments: { job_id: currentJobId },
    });
  } catch {
    // Best effort; still try to open monitor.
  }

  try {
    const result = (await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'mcpAppView', toolName: 'OpenMonitor' },
      } as never,
      PASSTHROUGH_SCHEMA,
    )) as { isError?: boolean } | undefined;
    if (!result?.isError) {
      return;
    }
  } catch {
    // Host does not support toggle-aux-pane mcpAppView; fall back to inline drawer.
  }

  inlineExpanded = !inlineExpanded;
  renderDrawer();
}

cardEl.addEventListener('click', () => {
  void openInMonitorOrExpand();
});

cardEl.addEventListener('keydown', (e) => {
  if (e.target !== cardEl) return;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    void openInMonitorOrExpand();
  }
});

stopBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!currentJobId) return;
  stopBtn.disabled = true;
  void app
    .callServerTool({ name: 'app_cancel_job', arguments: { job_id: currentJobId } })
    .then(() => pollJobOnce())
    .finally(() => {
      stopBtn.disabled = false;
    });
});

drawerCloseBtn.addEventListener('click', () => {
  inlineExpanded = false;
  renderDrawer();
});

app.ontoolinput = ({ arguments: args }) => {
  if (args && typeof args === 'object') {
    const rec = args as Record<string, unknown>;
    inputHint = {
      label: typeof rec.label === 'string' ? rec.label : undefined,
      prompt: typeof rec.prompt === 'string' ? rec.prompt : undefined,
      model: typeof rec.model === 'string' ? rec.model : undefined,
    };
    renderCard();
  }
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent as
    | { job?: JobData; job_id?: string }
    | undefined;
  const jobId = sc?.job_id || sc?.job?.job_id;
  if (typeof jobId === 'string' && jobId) {
    startTrackingJob(jobId, sc?.job);
    return;
  }
  // Fallback: extract job_id from text block if structuredContent was omitted
  const textBlock = Array.isArray(result?.content)
    ? result.content.find((c) => c && typeof c === 'object' && 'text' in c)
    : null;
  const rawText = textBlock && typeof textBlock.text === 'string' ? textBlock.text : '';
  const match = rawText.match(/\b(?:Started job|job_id[:\s"]+)"?([a-f0-9]{8,24})/i);
  if (match?.[1]) {
    startTrackingJob(match[1]);
  }
};

app.ontoolcancelled = () => {
  stopPolling();
  if (currentJob && isActive(currentJob.status)) {
    currentJob = { ...currentJob, status: 'cancelled' };
    renderCard();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) syncHostTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

const ro = new ResizeObserver(() => reportSize());
ro.observe(cardRoot);

async function init(): Promise<void> {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) syncHostTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  renderCard();
}

void init();
