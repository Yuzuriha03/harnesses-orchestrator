import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

type JobStatus = 'queued' | 'running' | 'done' | 'error' | 'cancelled';

interface JobSummary {
  job_id: string;
  label?: string | null;
  backend: 'pi' | 'codex' | string;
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
}

interface JobDetail extends JobSummary {
  prompt?: string;
  final_output?: string | null;
  error?: string | null;
}

interface StreamEvent {
  seq: number;
  ts_ms: number;
  kind: 'status' | 'thinking' | 'tool_call' | 'tool_result' | 'message' | 'stderr' | 'error' | string;
  title?: string;
  text: string;
}

interface ListJobsResponse {
  jobs?: JobSummary[];
}

interface GetJobResponse {
  job?: JobDetail;
  events?: StreamEvent[];
  next_seq?: number;
}

type FilterMode = 'all' | 'active' | 'done' | 'error';
type ViewMode = 'timeline' | 'final';

const ACTIVE_POLL_MS = 850;
const IDLE_POLL_MS = 3000;

const app = new App({ name: 'Workers Monitor', version: '0.1.0' }, {});

let jobs: JobSummary[] = [];
let selectedJobId: string | null = null;
let selectedDetail: JobDetail | null = null;
let loadedEvents: StreamEvent[] = [];
let nextSeq = 0;
let filterMode: FilterMode = 'all';
let viewMode: ViewMode = 'timeline';
let autoFollow = true;
let pollTimer: number | null = null;
let pollingInFlight = false;

const el = {
  runningPill: document.getElementById('running-pill') as HTMLSpanElement,
  runningCount: document.getElementById('running-count') as HTMLSpanElement,
  totalCount: document.getElementById('total-count') as HTMLSpanElement,
  refreshBtn: document.getElementById('refresh-btn') as HTMLButtonElement,
  clearBtn: document.getElementById('clear-btn') as HTMLButtonElement,
  jobList: document.getElementById('job-list') as HTMLUListElement,
  emptyList: document.getElementById('empty-list') as HTMLDivElement,
  detailEmpty: document.getElementById('detail-empty') as HTMLDivElement,
  detailBody: document.getElementById('detail-body') as HTMLDivElement,
  detailStatusBadge: document.getElementById('detail-status-badge') as HTMLSpanElement,
  detailTitle: document.getElementById('detail-title') as HTMLHeadingElement,
  detailElapsed: document.getElementById('detail-elapsed') as HTMLSpanElement,
  detailBackend: document.getElementById('detail-backend') as HTMLSpanElement,
  detailModel: document.getElementById('detail-model') as HTMLSpanElement,
  detailEffort: document.getElementById('detail-effort') as HTMLSpanElement,
  copySessionBtn: document.getElementById('copy-session-btn') as HTMLButtonElement,
  detailWorktree: document.getElementById('detail-worktree') as HTMLSpanElement,
  cancelBtn: document.getElementById('cancel-btn') as HTMLButtonElement,
  detailPrompt: document.getElementById('detail-prompt') as HTMLPreElement,
  timelinePane: document.getElementById('timeline-pane') as HTMLDivElement,
  finalPane: document.getElementById('final-pane') as HTMLDivElement,
  eventStream: document.getElementById('event-stream') as HTMLDivElement,
  finalOutput: document.getElementById('final-output') as HTMLPreElement,
  jumpBottomBtn: document.getElementById('jump-bottom-btn') as HTMLButtonElement,
  announcer: document.getElementById('announcer') as HTMLDivElement,
};

function announce(msg: string): void {
  el.announcer.textContent = '';
  requestAnimationFrame(() => {
    el.announcer.textContent = msg;
  });
}

function formatElapsed(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0.0s';
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m ${s}s`;
}

function formatTime(tsMs: number): string {
  try {
    return new Date(tsMs).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

function backendLabel(backend: string): string {
  if (backend === 'pi') return 'Pi CLI';
  if (backend === 'codex') return 'Codex CLI';
  return backend;
}

function matchesFilter(job: JobSummary): boolean {
  if (filterMode === 'active') return job.status === 'running' || job.status === 'queued';
  if (filterMode === 'done') return job.status === 'done';
  if (filterMode === 'error') return job.status === 'error' || job.status === 'cancelled';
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

function renderCounters(): void {
  const running = jobs.filter((j) => j.status === 'running' || j.status === 'queued').length;
  el.runningCount.textContent = String(running);
  el.runningPill.hidden = running === 0;
  el.totalCount.textContent = String(jobs.length);
}

function renderJobList(): void {
  renderCounters();
  const visible = jobs.filter(matchesFilter);
  el.emptyList.hidden = visible.length > 0;
  el.jobList.replaceChildren();

  for (const job of visible) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'job-card';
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
    title.textContent = job.label || job.job_id;

    titleWrap.append(dot, title);

    const elapsed = document.createElement('span');
    elapsed.className = 'mono muted';
    elapsed.textContent = formatElapsed(job.elapsed_seconds);

    top.append(titleWrap, elapsed);

    const sub = document.createElement('div');
    sub.className = 'job-card-sub';
    const effortPart = job.reasoning_effort ? ` · ${job.reasoning_effort}` : '';
    sub.textContent = `${backendLabel(job.backend)} · ${job.model}${effortPart}`;

    const activity = document.createElement('div');
    activity.className = 'job-card-activity';
    activity.textContent = job.last_activity || job.prompt_preview || job.status;

    btn.append(top, sub, activity);
    li.append(btn);
    el.jobList.append(li);
  }
}

function renderDetailHeader(job: JobDetail): void {
  el.detailEmpty.hidden = true;
  el.detailBody.hidden = false;

  el.detailStatusBadge.textContent = job.status;
  el.detailStatusBadge.dataset.status = job.status;
  el.detailTitle.textContent = job.label || job.job_id;
  el.detailElapsed.textContent = formatElapsed(job.elapsed_seconds);

  el.detailBackend.textContent = backendLabel(job.backend);
  el.detailModel.textContent = job.model;
  el.detailEffort.textContent = job.reasoning_effort || 'default';

  if (job.session_id) {
    el.copySessionBtn.hidden = false;
    el.copySessionBtn.textContent = `session: ${job.session_id.slice(0, 8)}…`;
    el.copySessionBtn.dataset.sessionId = job.session_id;
  } else {
    el.copySessionBtn.hidden = true;
  }

  if (job.worktree) {
    el.detailWorktree.hidden = false;
    el.detailWorktree.textContent = `worktree: ${job.worktree}`;
  } else {
    el.detailWorktree.hidden = true;
  }

  const isActive = job.status === 'running' || job.status === 'queued';
  el.cancelBtn.hidden = !isActive;
  el.cancelBtn.disabled = false;

  el.detailPrompt.textContent = job.prompt || job.prompt_preview || '(no prompt)';

  const finalText = job.final_output || job.error || (isActive ? '(Worker still running...)' : '(No output)');
  el.finalOutput.textContent = finalText;
}

function buildEventElement(ev: StreamEvent): HTMLElement {
  const card = document.createElement('article');
  card.className = 'event-item';
  card.dataset.kind = ev.kind;
  card.dataset.seq = String(ev.seq);

  if (ev.kind === 'thinking') {
    const details = document.createElement('details');
    details.className = 'thinking-details';
    const summary = document.createElement('summary');
    const preview = ev.text.replace(/\s+/g, ' ').slice(0, 90);
    summary.textContent = `Thinking (${formatTime(ev.ts_ms)}): ${preview}${ev.text.length > 90 ? '…' : ''}`;
    const pre = document.createElement('pre');
    pre.className = 'event-pre';
    pre.textContent = ev.text;
    details.append(summary, pre);
    card.append(details);
    return card;
  }

  const head = document.createElement('div');
  head.className = 'event-head';

  const title = document.createElement('span');
  title.className = 'event-title';
  title.textContent = ev.title || ev.kind;

  const ts = document.createElement('span');
  ts.className = 'mono';
  ts.textContent = formatTime(ev.ts_ms);

  head.append(title, ts);
  card.append(head);

  if (ev.text) {
    if (ev.kind === 'message') {
      const p = document.createElement('div');
      p.className = 'event-message-text';
      p.textContent = ev.text;
      card.append(p);
    } else {
      const pre = document.createElement('pre');
      pre.className = 'event-pre';
      pre.textContent = ev.text;
      card.append(pre);
    }
  }

  return card;
}

function appendEvents(events: StreamEvent[]): void {
  if (events.length === 0) return;
  const shouldStick = autoFollow && viewMode === 'timeline';
  const frag = document.createDocumentFragment();
  for (const ev of events) {
    loadedEvents.push(ev);
    frag.append(buildEventElement(ev));
  }
  el.eventStream.append(frag);
  if (shouldStick) {
    scrollToBottom();
  } else if (viewMode === 'timeline') {
    el.jumpBottomBtn.hidden = false;
  }
}

async function callAppTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T | null> {
  try {
    const result = await app.callServerTool({ name, arguments: args });
    if (result?.structuredContent && typeof result.structuredContent === 'object') {
      return result.structuredContent as T;
    }
    const textBlock = result?.content?.find((b) => b.type === 'text');
    if (textBlock && 'text' in textBlock && typeof textBlock.text === 'string') {
      return JSON.parse(textBlock.text) as T;
    }
    return null;
  } catch {
    return null;
  }
}

async function selectJob(jobId: string): Promise<void> {
  if (selectedJobId !== jobId) {
    selectedJobId = jobId;
    loadedEvents = [];
    nextSeq = 0;
    autoFollow = true;
    el.eventStream.replaceChildren();
    el.jumpBottomBtn.hidden = true;
    renderJobList();
  }
  await refreshSelectedJob();
}

async function refreshSelectedJob(): Promise<void> {
  if (!selectedJobId) return;
  const data = await callAppTool<GetJobResponse>('app_get_job', {
    job_id: selectedJobId,
    since_seq: nextSeq,
  });
  if (!data?.job) return;
  selectedDetail = data.job;
  renderDetailHeader(data.job);
  if (Array.isArray(data.events) && data.events.length > 0) {
    appendEvents(data.events);
  }
  if (typeof data.next_seq === 'number') {
    nextSeq = Math.max(nextSeq, data.next_seq);
  }
}

async function refreshAll(): Promise<void> {
  if (pollingInFlight) return;
  pollingInFlight = true;
  try {
    const data = await callAppTool<ListJobsResponse>('app_list_jobs', {});
    if (data?.jobs) {
      applyJobList(data.jobs);
    }
    if (selectedJobId) {
      await refreshSelectedJob();
    }
  } finally {
    pollingInFlight = false;
    scheduleNextPoll();
  }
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
    el.eventStream.replaceChildren();
    if (!selectedJobId) {
      selectedDetail = null;
      el.detailEmpty.hidden = false;
      el.detailBody.hidden = true;
    }
  }
  renderJobList();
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

// UI event wiring
for (const btn of document.querySelectorAll<HTMLButtonElement>('.filter-btn')) {
  btn.addEventListener('click', () => {
    filterMode = (btn.dataset.filter as FilterMode) || 'all';
    for (const sibling of document.querySelectorAll<HTMLButtonElement>('.filter-btn')) {
      sibling.setAttribute('aria-pressed', String(sibling === btn));
    }
    renderJobList();
  });
}

for (const btn of document.querySelectorAll<HTMLButtonElement>('.view-btn')) {
  btn.addEventListener('click', () => {
    viewMode = (btn.dataset.view as ViewMode) || 'timeline';
    for (const sibling of document.querySelectorAll<HTMLButtonElement>('.view-btn')) {
      sibling.setAttribute('aria-pressed', String(sibling === btn));
    }
    el.timelinePane.hidden = viewMode !== 'timeline';
    el.finalPane.hidden = viewMode !== 'final';
    if (viewMode === 'timeline' && autoFollow) {
      scrollToBottom();
    } else if (viewMode !== 'timeline') {
      el.jumpBottomBtn.hidden = true;
    }
  });
}

el.timelinePane.addEventListener('scroll', () => {
  autoFollow = isNearBottom(el.timelinePane);
  if (autoFollow) {
    el.jumpBottomBtn.hidden = true;
  }
});

el.jumpBottomBtn.addEventListener('click', scrollToBottom);

el.refreshBtn.addEventListener('click', () => {
  void refreshAll();
});

el.clearBtn.addEventListener('click', async () => {
  await callAppTool('app_clear_finished', {});
  announce('Cleared finished worker sessions');
  await refreshAll();
});

el.cancelBtn.addEventListener('click', async () => {
  if (!selectedJobId) return;
  el.cancelBtn.disabled = true;
  await callAppTool('app_cancel_job', { job_id: selectedJobId });
  announce('Cancellation requested');
  await refreshAll();
});

el.copySessionBtn.addEventListener('click', async () => {
  const sid = el.copySessionBtn.dataset.sessionId;
  if (!sid) return;
  try {
    await navigator.clipboard.writeText(sid);
    const prev = el.copySessionBtn.textContent;
    el.copySessionBtn.textContent = 'Copied!';
    announce('Session ID copied');
    window.setTimeout(() => {
      el.copySessionBtn.textContent = prev;
    }, 1200);
  } catch {
    announce('Could not copy session ID');
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    void refreshAll();
  }
});

// Register MCP App handlers BEFORE connect()
app.ontoolresult = (result) => {
  const sc = result?.structuredContent as ListJobsResponse | undefined;
  if (sc?.jobs) {
    applyJobList(sc.jobs);
    if (selectedJobId) {
      void refreshSelectedJob();
    }
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init(): Promise<void> {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  await refreshAll();
}

void init();
