import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { summarizeCommandStep, unwrapShellCommand } from './command-summary.ts';
import {
  applyStaticI18n,
  formatRelativeTimeLocalized,
  LOCALE_NATIVE_NAMES,
  setLocale,
  SUPPORTED_LOCALES,
  t,
  type I18nKey,
  type SupportedLocale,
} from './i18n/index.ts';

type JobStatus = 'queued' | 'running' | 'done' | 'error' | 'cancelled';
type HarnessType =
  | 'pi'
  | 'codex'
  | 'claude'
  | 'gemini'
  | 'opencode'
  | 'dsh'
  | 'copilot'
  | 'cursor'
  | 'qwen'
  | 'kimi'
  | 'droid'
  | 'amp'
  | 'goose'
  | 'acp'
  | 'custom';
type ModelRole = 'execution' | 'advisor' | 'both';
type AdvisorReviewMode = 'off' | 'selective' | 'always';
type CollabMode = 'off' | 'on-demand' | 'auto-batch';
type DelegationMode = 'on-demand' | 'prefer-workers' | 'strict-workers';
type AgyOrchestratorMode = 'hybrid' | 'external-executor' | 'off';

interface DispatchPolicy {
  delegationMode?: DelegationMode;
  agyOrchestratorMode?: AgyOrchestratorMode;
  advisorReviewMode: AdvisorReviewMode;
  collabMode?: CollabMode;
  auditOnly?: boolean;
  requireAudit?: boolean;
  executionMaxRetries: number;
  advisorMaxRetries: number;
  autoFallback?: boolean;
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
  conversation_id?: string | null;
  conversation_title?: string | null;
  collab_group_id?: string | null;
  collab_peer_handle?: string | null;
  role?: 'execution' | 'advisor' | null;
  agent_name?: string | null;
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access' | null;
  run_started_at_ms?: number | null;
  first_token_at_ms?: number | null;
  ttft_ms?: number | null;
  output_tps?: number | null;
  cache_hit_pct?: number | null;
  transport?: string | null;
  live_steerable?: boolean;
  steered_live_count?: number;
}

interface QueuedFollowupView {
  followup_id: string;
  index: number;
  prompt: string;
  reasoning_effort?: string | null;
  label?: string | null;
  requested_at_ms: number;
}

interface JobDetail extends JobSummary {
  prompt?: string;
  final_output?: string | null;
  error?: string | null;
  context_files?: string[];
  queued_followups?: QueuedFollowupView[];
}

interface StreamEvent {
  seq: number;
  ts_ms: number;
  kind: 'status' | 'thinking' | 'tool_call' | 'tool_result' | 'message' | 'stderr' | 'error' | string;
  title?: string;
  text: string;
  raw_line?: number;
}

interface TranscriptCapabilities {
  read: boolean;
  rewind: boolean;
  fork: boolean;
  delete?: boolean;
}

interface RewindPoint {
  seq: number;
  raw_line: number;
  ts_ms: number;
  kind: string;
  label: string;
}

interface TranscriptInfo {
  source: 'cli' | 'plugin';
  path: string | null;
  version: string | null;
  capabilities: TranscriptCapabilities;
  raw_line_count: number;
  has_trailing_error: boolean;
  first_trailing_error_line: number | null;
  rewind_points: RewindPoint[];
}

interface HarnessConfig {
  id: string;
  type: HarnessType;
  displayName: string;
  enabled: boolean;
  userAdded?: boolean;
  command?: string;
  extraArgs?: string[];
  env?: Record<string, string>;
  argsTemplate?: string[];
  resumeArgsTemplate?: string[];
  promptMode?: 'stdin' | 'arg';
  outputMode?: 'text' | 'jsonl';
  inheritLocalCredentials?: boolean;
  inheritDesktopProviders?: boolean;
  allowFullAccess?: boolean;
  mapWorkspaceWriteToFullAccess?: boolean;
  transport?: 'auto' | 'bidirectional' | 'oneshot';
}

type EffortRole = 'execution' | 'advisor';

interface RoleEffortConfig {
  allowedEfforts?: string[];
  defaultEffort?: string | null;
  userGatedEfforts?: string[];
}

interface ModelProfile {
  id: string;
  label: string;
  harness: string;
  model: string;
  aliases?: string[];
  role: ModelRole;
  userAdded?: boolean;
  supportedEfforts?: string[];
  allowedEfforts?: string[];
  defaultEffort?: string | null;
  userGatedEfforts?: string[];
  roleEfforts?: Partial<Record<EffortRole, RoleEffortConfig>>;
  defaultSandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
}

interface UserConfig {
  version: 1;
  maxWorkers: number;
  defaultSandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  defaultExecutionProfile: string;
  defaultAdvisorProfile: string;
  fallbackExecutionProfile?: string;
  fallbackAdvisorProfile?: string;
  persistHistory: boolean;
  persistThinking?: boolean;
  uiLocale?: string;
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
  authoritativeCatalog?: boolean;
}

interface ModelDiscoveryResult {
  models: DiscoveredModel[];
  harnesses: HarnessDiscoverySummary[];
}

type MainTab = 'workers' | 'collab' | 'usage' | 'settings';
type UsageRange = 'all' | '24h' | '7d' | '30d';
type RailViewMode = 'tree' | 'list';

interface CollabPeerView {
  handle: string;
  status: string;
  summary?: string | null;
  role: string;
  backend: string;
  model: string;
  harness_id: string;
  sandbox: string;
  owned_paths: string[];
  worktree_status: string;
  workspace_isolation?: 'worktree' | 'shared';
  base_commit?: string | null;
  changed_files_count?: number | null;
  changed_files?: Array<{ path: string; status: string }> | null;
  standby?: boolean;
  wake_on?: string[];
  wake_count?: number;
  max_wake_rounds?: number;
  current_job_id?: string | null;
  session_id?: string | null;
  waiting?: boolean;
  worktree_path?: string | null;
  workdir?: string | null;
  last_wake_error?: string | null;
  job_history?: string[];
  unacked_count?: number;
}

interface CollabGroupView {
  group_id: string;
  conversation_id: string;
  title?: string | null;
  conversation_title?: string | null;
  status: 'active' | 'closed';
  archived?: boolean;
  settled?: boolean;
  relay_enabled?: boolean;
  created_at_ms: number;
  updated_at_ms: number;
  closed_at_ms: number | null;
  latest_seq: number;
  message_count: number;
  state_revision?: number;
  journal_truncated?: boolean;
  peers: CollabPeerView[];
}

interface CollabRecipientState {
  routing: string;
  delivery: string;
  observation: string;
  deliveredAtMs?: number;
  ackedAtMs?: number;
}

interface CollabMessageView {
  msgId: string;
  groupId: string;
  seq: number;
  createdAtMs: number;
  from: string;
  to: string;
  kind: string;
  subject: string;
  body: string;
  recipients: Record<string, CollabRecipientState>;
}

interface UsageAnalyticsTotals {
  job_count: number;
  active_count: number;
  done_count: number;
  error_count: number;
  cancelled_count: number;
  input_tokens: number;
  uncached_input_tokens?: number;
  prompt_tokens?: number;
  output_tokens: number;
  cache_read_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cache_hit_pct: number | null;
  avg_ttft_ms: number | null;
  median_ttft_ms: number | null;
  avg_tps: number | null;
  tps_sample_count: number;
  ttft_sample_count: number;
  total_elapsed_seconds: number;
}

interface UsageModelRow {
  key: string;
  harness_id: string;
  backend: string;
  model: string;
  job_count: number;
  input_tokens: number;
  uncached_input_tokens?: number;
  prompt_tokens?: number;
  output_tokens: number;
  cache_read_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cache_hit_pct: number | null;
  avg_ttft_ms: number | null;
  avg_tps: number | null;
  total_elapsed_seconds: number;
}

interface UsageWorkerRun {
  job_id: string;
  agent_name: string | null;
  label: string | null;
  role: 'execution' | 'advisor' | null;
  harness_id: string;
  backend: string;
  model: string;
  status: string;
  started_at_ms: number;
  elapsed_seconds: number;
  ttft_ms: number | null;
  output_tps: number | null;
  cache_hit_pct: number | null;
  total_tokens?: number;
  usage: JobUsage | null;
  conversation_id?: string | null;
  conversation_title?: string | null;
}

interface UsageConversationRow {
  group_key: string;
  conversation_id: string | null;
  conversation_title: string | null;
  workdir: string | null;
  job_count: number;
  exec_count: number;
  advisor_count: number;
  input_tokens: number;
  uncached_input_tokens?: number;
  prompt_tokens?: number;
  output_tokens: number;
  cache_read_tokens: number;
  total_tokens: number;
  cache_hit_pct: number | null;
  avg_ttft_ms: number | null;
  avg_tps: number | null;
  total_elapsed_seconds: number;
  last_activity_ms: number;
  workers: UsageWorkerRun[];
}

interface UsageAnalyticsResponse {
  range: UsageRange;
  generated_at_ms: number;
  totals: UsageAnalyticsTotals;
  by_model: UsageModelRow[];
  by_conversation: UsageConversationRow[];
  recent_runs: UsageWorkerRun[];
}

const ACTIVE_POLL_MS = 850;
const IDLE_POLL_MS = 3000;
const SVG_NS = 'http://www.w3.org/2000/svg';

const app = new App({ name: 'Workers Monitor', version: '1.1.1' }, {});

let activeTab: MainTab = 'workers';
let railViewMode: RailViewMode = 'tree';
let jobs: JobSummary[] = [];
let selectedJobId: string | null = null;
let selectedDetail: JobDetail | null = null;
let selectedTranscript: TranscriptInfo | null = null;
let selectedTranscriptVersion: string | null = null;
let loadedEvents: StreamEvent[] = [];
let nextSeq = 0;
let earliestLoadedSeq: number | null = null;
let totalJobEvents = 0;
let hasMoreEarlierEvents = false;
let loadingEarlierEvents = false;
const chainTurnCache = new Map<
  string,
  {
    detail: JobDetail;
    events: StreamEvent[];
    transcriptSource?: 'cli' | 'plugin';
    hasMoreBefore?: boolean;
  }
>();
const expandedTurnPrompts = new Set<string>();
let lastRailRenderKey = '';
let searchQuery = '';
let autoFollow = true;
let lastTimelineScrollTop = 0;
let smoothScrollLockUntil = 0;
let pollTimer: number | null = null;
let pollingInFlight = false;
let canSendChat = false;
let promptExpanded = false;
let currentCleanPrompt = '';
let lastRenderedSignature = '';
let lastPromptChromeKey = '';
let lastHandledFocusSeq = 0;

let currentConfig: UserConfig | null = null;
let currentConfigPath = '';
let currentConfigRevision = '';
let lastSyncedRawJson = '';
let savedConfigSnapshotJson = '';
let pendingRawAuditOnlyMerge: boolean | null = null;
let resetConfirmTimer: number | null = null;
let resetConfirmArmed = false;
let refreshConfirmTimer: number | null = null;
let refreshConfirmArmed = false;
let bulkCleanupBusy = false;
let probesById = new Map<string, ProbeResult>();
let probesLoaded = false;
let discoveryLoaded = false;
let settingsRendered = false;
let persistedAuditOnly = false;
let settingsMetaLoaded = false;
let settingsLoadSeq = 0;
let usageRange: UsageRange = 'all';
let usageLoadSeq = 0;
let usageLoadInFlight = false;
let lastUsageAnalytics: UsageAnalyticsResponse | null = null;
const openUsageConvKeys = new Set<string>();
let usageConvDefaultOpened = false;
const copyResetTimers = new WeakMap<HTMLButtonElement, number>();
let discoveredModels: DiscoveredModel[] = [];
let discoveredHarnesses: HarnessDiscoverySummary[] = [];
let discoverHarnessFilter = 'all';
let discoverSearchQuery = '';
const selectedDiscoveredKeys = new Set<string>();
const deselectedDiscoveredKeys = new Set<string>();
const openHarnessIds = new Set<string>();
const openModelIds = new Set<string>();
const collapsedOrgNodes = new Set<string>();
const collapsibleState = new Map<string, boolean>();
const openSteps = new Set<string>();
const renderedStepKeys = new Set<string>();
let liveScroll = { key: '', pinned: true, top: 0 };
let queuePanelCollapsed = false;
let editingFollowupId: string | null = null;
let editingFollowupDraft = '';
let lastQueueRenderKey = '';
let queueMutationInFlight = false;
let lastSteerCompositionEndAt: number | null = null;

const el = {
  tabWorkers: document.getElementById('tab-workers') as HTMLButtonElement,
  tabCollab: document.getElementById('tab-collab') as HTMLButtonElement,
  collabTabBadge: document.getElementById('collab-tab-badge') as HTMLSpanElement,
  tabUsage: document.getElementById('tab-usage') as HTMLButtonElement,
  tabSettings: document.getElementById('tab-settings') as HTMLButtonElement,
  panelWorkers: document.getElementById('panel-workers') as HTMLDivElement,
  panelCollab: document.getElementById('panel-collab') as HTMLDivElement,
  panelUsage: document.getElementById('panel-usage') as HTMLDivElement,
  panelSettings: document.getElementById('panel-settings') as HTMLDivElement,
  collabGroupsCount: document.getElementById('collab-groups-count') as HTMLSpanElement,
  collabJoinSessionBtn: document.getElementById('collab-join-session-btn') as HTMLButtonElement,
  collabGroupList: document.getElementById('collab-group-list') as HTMLUListElement,
  collabEmptyList: document.getElementById('collab-empty-list') as HTMLDivElement,
  collabDetailEmpty: document.getElementById('collab-detail-empty') as HTMLDivElement,
  collabDetailBody: document.getElementById('collab-detail-body') as HTMLDivElement,
  collabGroupTitle: document.getElementById('collab-group-title') as HTMLHeadingElement,
  collabGroupIdBtn: document.getElementById('collab-group-id-btn') as HTMLButtonElement,
  collabGroupStatus: document.getElementById('collab-group-status') as HTMLSpanElement,
  collabGroupRelayPill: document.getElementById('collab-group-relay-pill') as HTMLSpanElement,
  collabAddPeerBtn: document.getElementById('collab-add-peer-btn') as HTMLButtonElement,
  collabCloseGroupBtn: document.getElementById('collab-close-group-btn') as HTMLButtonElement,
  collabPeersMeta: document.getElementById('collab-peers-meta') as HTMLSpanElement,
  collabPeersGrid: document.getElementById('collab-peers-grid') as HTMLDivElement,
  collabMessagesMeta: document.getElementById('collab-messages-meta') as HTMLSpanElement,
  collabMessagesEmpty: document.getElementById('collab-messages-empty') as HTMLDivElement,
  collabMessageList: document.getElementById('collab-message-list') as HTMLOListElement,
  collabComposerDock: document.getElementById('collab-composer-dock') as HTMLDivElement,
  collabFeedbackRow: document.getElementById('collab-feedback-row') as HTMLDivElement,
  collabFeedback: document.getElementById('collab-feedback') as HTMLSpanElement,
  collabComposerForm: document.getElementById('collab-composer-form') as HTMLFormElement,
  collabToSelect: document.getElementById('collab-to-select') as HTMLSelectElement,
  collabKindSelect: document.getElementById('collab-kind-select') as HTMLSelectElement,
  collabSubjectInput: document.getElementById('collab-subject-input') as HTMLInputElement,
  collabBodyInput: document.getElementById('collab-body-input') as HTMLTextAreaElement,
  collabSendBtn: document.getElementById('collab-send-btn') as HTMLButtonElement,
  usageRangeBtns: Array.from(document.querySelectorAll<HTMLButtonElement>('.usage-range-btn')),
  usageKpiTokens: document.getElementById('usage-kpi-tokens') as HTMLSpanElement,
  usageKpiTokensSub: document.getElementById('usage-kpi-tokens-sub') as HTMLSpanElement,
  usageKpiCache: document.getElementById('usage-kpi-cache') as HTMLSpanElement,
  usageKpiCacheSub: document.getElementById('usage-kpi-cache-sub') as HTMLSpanElement,
  usageKpiTps: document.getElementById('usage-kpi-tps') as HTMLSpanElement,
  usageKpiTpsSub: document.getElementById('usage-kpi-tps-sub') as HTMLSpanElement,
  usageKpiTtft: document.getElementById('usage-kpi-ttft') as HTMLSpanElement,
  usageKpiTtftSub: document.getElementById('usage-kpi-ttft-sub') as HTMLSpanElement,
  usageEmpty: document.getElementById('usage-empty') as HTMLDivElement,
  usageContent: document.getElementById('usage-content') as HTMLDivElement,
  usageModelsSummary: document.getElementById('usage-models-summary') as HTMLSpanElement,
  usageModelsList: document.getElementById('usage-models-list') as HTMLDivElement,
  usageConvsSummary: document.getElementById('usage-convs-summary') as HTMLSpanElement,
  usageConvsList: document.getElementById('usage-convs-list') as HTMLDivElement,
  usageRunsSummary: document.getElementById('usage-runs-summary') as HTMLSpanElement,
  usageRunsList: document.getElementById('usage-runs-list') as HTMLDivElement,
  topbarDivider: document.getElementById('topbar-divider') as HTMLSpanElement,
  topbarJobTitle: document.getElementById('topbar-job-title') as HTMLSpanElement,
  auditOnlyToggleBtn: document.getElementById('audit-only-toggle-btn') as HTMLButtonElement,
  refreshBtn: document.getElementById('refresh-btn') as HTMLButtonElement,
  clearBtn: document.getElementById('clear-btn') as HTMLButtonElement,
  bulkCleanupDialog: document.getElementById('bulk-cleanup-dialog') as HTMLDialogElement,
  bulkCleanupForm: document.getElementById('bulk-cleanup-form') as HTMLFormElement,
  cleanupScopeAll: document.getElementById('cleanup-scope-all') as HTMLInputElement,
  cleanupScopeConv: document.getElementById('cleanup-scope-conv') as HTMLInputElement,
  cleanupScopeAge: document.getElementById('cleanup-scope-age') as HTMLInputElement,
  cleanupAllCount: document.getElementById('cleanup-all-count') as HTMLSpanElement,
  cleanupConvControls: document.getElementById('cleanup-conv-controls') as HTMLDivElement,
  cleanupConvSelect: document.getElementById('cleanup-conv-select') as HTMLSelectElement,
  cleanupAgeControls: document.getElementById('cleanup-age-controls') as HTMLDivElement,
  cleanupDayPresets: document.getElementById('cleanup-day-presets') as HTMLDivElement,
  cleanupDaysInput: document.getElementById('cleanup-days-input') as HTMLInputElement,
  cleanupDeleteCli: document.getElementById('cleanup-delete-cli') as HTMLInputElement,
  cleanupPreview: document.getElementById('cleanup-preview') as HTMLDivElement,
  cleanupCancelBtn: document.getElementById('cleanup-cancel-btn') as HTMLButtonElement,
  cleanupConfirmBtn: document.getElementById('cleanup-confirm-btn') as HTMLButtonElement,
  cancelBtn: document.getElementById('cancel-btn') as HTMLButtonElement,
  moreActionsMenu: document.getElementById('more-actions-menu') as HTMLDetailsElement,
  copySessionBtn: document.getElementById('copy-session-btn') as HTMLButtonElement,
  rewindSessionBtn: document.getElementById('rewind-session-btn') as HTMLButtonElement,
  forkSessionBtn: document.getElementById('fork-session-btn') as HTMLButtonElement,
  joinCollabBtn: document.getElementById('join-collab-btn') as HTMLButtonElement,
  deleteSessionBtn: document.getElementById('delete-session-btn') as HTMLButtonElement,
  exportMdBtn: document.getElementById('export-md-btn') as HTMLButtonElement,
  sendChatBtn: document.getElementById('send-chat-btn') as HTMLButtonElement,
  jobSearch: document.getElementById('job-search') as HTMLInputElement,
  railViewTree: document.getElementById('rail-view-tree') as HTMLButtonElement,
  railViewList: document.getElementById('rail-view-list') as HTMLButtonElement,
  jobListScroll: document.getElementById('job-list-scroll') as HTMLDivElement,
  orgTreeSection: document.getElementById('org-tree-section') as HTMLDivElement,
  activeSection: document.getElementById('active-section') as HTMLDivElement,
  activeCountBadge: document.getElementById('active-count-badge') as HTMLSpanElement,
  activeJobList: document.getElementById('active-job-list') as HTMLUListElement,
  recentSection: document.getElementById('recent-section') as HTMLDivElement,
  recentCountBadge: document.getElementById('recent-count-badge') as HTMLSpanElement,
  recentJobList: document.getElementById('recent-job-list') as HTMLUListElement,
  emptyList: document.getElementById('empty-list') as HTMLDivElement,
  detailEmpty: document.getElementById('detail-empty') as HTMLDivElement,
  detailBody: document.getElementById('detail-body') as HTMLDivElement,
  detailLineage: document.getElementById('detail-lineage') as HTMLElement,
  promptBubble: document.getElementById('prompt-bubble') as HTMLDivElement,
  detailPromptText: document.getElementById('detail-prompt-text') as HTMLDivElement,
  promptBubbleFoot: document.getElementById('prompt-bubble-foot') as HTMLDivElement,
  promptTime: document.getElementById('prompt-time') as HTMLSpanElement,
  copyPromptBtn: document.getElementById('copy-prompt-btn') as HTMLButtonElement,
  rewindPromptBtn: document.getElementById('rewind-prompt-btn') as HTMLButtonElement,
  contextFilesBar: document.getElementById('context-files-bar') as HTMLDivElement,
  detailAlerts: document.getElementById('detail-alerts') as HTMLDivElement,
  detailIdle: document.getElementById('detail-idle') as HTMLSpanElement,
  detailFallback: document.getElementById('detail-fallback') as HTMLSpanElement,
  earlierEventsBar: document.getElementById('earlier-events-bar') as HTMLDivElement,
  loadEarlierBtn: document.getElementById('load-earlier-btn') as HTMLButtonElement,
  worktreeBar: document.getElementById('worktree-bar') as HTMLDivElement,
  changesCardHeader: document.getElementById('changes-card-header') as HTMLDivElement,
  detailWorktree: document.getElementById('detail-worktree') as HTMLSpanElement,
  changesCardDiff: document.getElementById('changes-card-diff') as HTMLSpanElement,
  changesCardFiles: document.getElementById('changes-card-files') as HTMLDivElement,
  wtDiffBtn: document.getElementById('wt-diff-btn') as HTMLButtonElement,
  wtApplyBtn: document.getElementById('wt-apply-btn') as HTMLButtonElement,
  wtRemoveBtn: document.getElementById('wt-remove-btn') as HTMLButtonElement,
  wtDiffDetails: document.getElementById('wt-diff-details') as HTMLDetailsElement,
  wtDiffPre: document.getElementById('wt-diff-pre') as HTMLPreElement,
  responseActions: document.getElementById('response-actions') as HTMLDivElement,
  copyOutputBtn: document.getElementById('copy-output-btn') as HTMLButtonElement,
  inlineExportBtn: document.getElementById('inline-export-btn') as HTMLButtonElement,
  inlineSendBtn: document.getElementById('inline-send-btn') as HTMLButtonElement,
  inlineForkBtn: document.getElementById('inline-fork-btn') as HTMLButtonElement,
  responseMetaTail: document.getElementById('response-meta-tail') as HTMLSpanElement,
  timelinePane: document.getElementById('timeline-pane') as HTMLDivElement,
  eventStream: document.getElementById('event-stream') as HTMLDivElement,
  jumpTopBtn: document.getElementById('jump-top-btn') as HTMLButtonElement,
  jumpBottomBtn: document.getElementById('jump-bottom-btn') as HTMLButtonElement,
  steerBar: document.getElementById('steer-bar') as HTMLDivElement,
  steerLinksRow: document.getElementById('steer-links-row') as HTMLDivElement,
  steerQueuedPill: document.getElementById('steer-queued-pill') as HTMLButtonElement,
  steerClearQueueBtn: document.getElementById('steer-clear-queue-btn') as HTMLButtonElement,
  steerFromBtn: document.getElementById('steer-from-btn') as HTMLButtonElement,
  steerToBtn: document.getElementById('steer-to-btn') as HTMLButtonElement,
  steerFeedback: document.getElementById('steer-feedback') as HTMLSpanElement,
  steerQueuePanel: document.getElementById('steer-queue-panel') as HTMLDivElement,
  steerQueueList: document.getElementById('steer-queue-list') as HTMLOListElement,
  steerForm: document.getElementById('steer-form') as HTMLFormElement,
  steerInput: document.getElementById('steer-input') as HTMLInputElement,
  composerModelPill: document.getElementById('composer-model-pill') as HTMLSpanElement,
  steerLiveBtn: document.getElementById('steer-live-btn') as HTMLButtonElement,
  steerFollowupBtn: document.getElementById('steer-followup-btn') as HTMLButtonElement,
  steerInterruptBtn: document.getElementById('steer-interrupt-btn') as HTMLButtonElement,
  composerStopBtn: document.getElementById('composer-stop-btn') as HTMLButtonElement,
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
  cfgUiLocale: document.getElementById('cfg-ui-locale') as HTMLSelectElement,
  cfgMaxWorkers: document.getElementById('cfg-max-workers') as HTMLInputElement,
  cfgDefaultSandbox: document.getElementById('cfg-default-sandbox') as HTMLSelectElement,
  cfgDefaultExec: document.getElementById('cfg-default-exec') as HTMLSelectElement,
  cfgDefaultAdvisor: document.getElementById('cfg-default-advisor') as HTMLSelectElement,
  cfgFallbackExec: document.getElementById('cfg-fallback-exec') as HTMLSelectElement,
  cfgFallbackAdvisor: document.getElementById('cfg-fallback-advisor') as HTMLSelectElement,
  cfgPersistHistory: document.getElementById('cfg-persist-history') as HTMLInputElement,
  cfgPersistThinking: document.getElementById('cfg-persist-thinking') as HTMLInputElement,
  polDelegationMode: document.getElementById('pol-delegation-mode') as HTMLSelectElement,
  polAgyMode: document.getElementById('pol-agy-mode') as HTMLSelectElement,
  polAuditOnly: document.getElementById('pol-audit-only') as HTMLInputElement,
  polRequireAudit: document.getElementById('pol-require-audit') as HTMLInputElement,
  polReviewMode: document.getElementById('pol-review-mode') as HTMLSelectElement,
  polCollabMode: document.getElementById('pol-collab-mode') as HTMLSelectElement,
  polExecRetries: document.getElementById('pol-exec-retries') as HTMLInputElement,
  polAdvisorRetries: document.getElementById('pol-advisor-retries') as HTMLInputElement,
  polAutoFallback: document.getElementById('pol-auto-fallback') as HTMLInputElement,
  polParallel: document.getElementById('pol-parallel') as HTMLInputElement,
  polSkipFrontend: document.getElementById('pol-skip-frontend') as HTMLInputElement,
  polSkipText: document.getElementById('pol-skip-text') as HTMLInputElement,
  polSkipTrivial: document.getElementById('pol-skip-trivial') as HTMLInputElement,
  polCustomNotes: document.getElementById('pol-custom-notes') as HTMLTextAreaElement,
  harnessesEditor: document.getElementById('harnesses-editor') as HTMLDivElement,
  harnessPresetSelect: document.getElementById('harness-preset-select') as HTMLSelectElement,
  addHarnessBtn: document.getElementById('add-harness-btn') as HTMLButtonElement,
  modelsEditor: document.getElementById('models-editor') as HTMLDivElement,
  addModelBtn: document.getElementById('add-model-btn') as HTMLButtonElement,
  rawJsonTextarea: document.getElementById('raw-json-textarea') as HTMLTextAreaElement,
  applyRawJsonBtn: document.getElementById('apply-raw-json-btn') as HTMLButtonElement,
  collabJoinDialog: document.getElementById('collab-join-dialog') as HTMLDialogElement,
  collabJoinForm: document.getElementById('collab-join-form') as HTMLFormElement,
  collabJoinDisabledNote: document.getElementById('collab-join-disabled-note') as HTMLDivElement,
  collabJoinAuditNote: document.getElementById('collab-join-audit-note') as HTMLDivElement,
  collabJoinGroupSelect: document.getElementById('collab-join-group-select') as HTMLSelectElement,
  collabJoinNameField: document.getElementById('collab-join-name-field') as HTMLDivElement,
  collabJoinGroupName: document.getElementById('collab-join-group-name') as HTMLInputElement,
  collabJoinSelectedCount: document.getElementById('collab-join-selected-count') as HTMLSpanElement,
  collabJoinSelectAllBtn: document.getElementById('collab-join-select-all-btn') as HTMLButtonElement,
  collabJoinClearBtn: document.getElementById('collab-join-clear-btn') as HTMLButtonElement,
  collabJoinSessionSearch: document.getElementById('collab-join-session-search') as HTMLInputElement,
  collabJoinSessionList: document.getElementById('collab-join-session-list') as HTMLDivElement,
  collabJoinEmptySessions: document.getElementById('collab-join-empty-sessions') as HTMLParagraphElement,
  collabJoinPrompt: document.getElementById('collab-join-prompt') as HTMLTextAreaElement,
  collabJoinError: document.getElementById('collab-join-error') as HTMLDivElement,
  collabJoinCancelBtn: document.getElementById('collab-join-cancel-btn') as HTMLButtonElement,
  collabJoinSubmitBtn: document.getElementById('collab-join-submit-btn') as HTMLButtonElement,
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

function formatShortDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '1s';
  if (sec < 60) return `${Math.max(1, Math.round(sec))}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  if (s < 5 || s === 60) return `${s === 60 ? m + 1 : m}m`;
  return `${m}m ${s}s`;
}

function formatGroupTimer(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  if (totalSec < 3600) {
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${m}m ${s}s`;
  }
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${h}h ${m}m ${s}s`;
}

function formatLiveDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '1s';
  return formatGroupTimer(Math.max(1, Math.floor(sec)) * 1000);
}

function formatWorkedDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '1s';
  if (sec < 60) return `${Math.max(1, Math.round(sec))}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h}h ${m}m`;
}

function formatRelativeTime(tsMs: number): string {
  return formatRelativeTimeLocalized(tsMs);
}

function formatCompactNumber(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatTtft(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatTps(tps?: number | null): string {
  if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) return '';
  return `${tps.toFixed(1)} tok/s`;
}

function computeDisplayTotalTokens(usage?: JobUsage | null, backend?: string | null): number {
  if (!usage) return 0;
  if (typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens)) {
    return Math.max(0, usage.total_tokens);
  }
  const input = typeof usage.input_tokens === 'number' && Number.isFinite(usage.input_tokens) ? Math.max(0, usage.input_tokens) : 0;
  const output = typeof usage.output_tokens === 'number' && Number.isFinite(usage.output_tokens) ? Math.max(0, usage.output_tokens) : 0;
  const cache = typeof usage.cache_read_tokens === 'number' && Number.isFinite(usage.cache_read_tokens) ? Math.max(0, usage.cache_read_tokens) : 0;
  const inclusive = backend === 'codex' || backend === 'gemini' || backend === 'copilot';
  const prompt = cache > input ? input + cache : inclusive ? Math.max(input, cache) : input + cache;
  return prompt + output;
}

function formatTokens(usage?: JobUsage | null, cacheHitPct?: number | null, backend?: string | null): string {
  const total = computeDisplayTotalTokens(usage, backend);
  if (!total) return '';
  const base = t('usage.tok_short', { n: formatCompactNumber(total) });
  if (typeof cacheHitPct === 'number' && Number.isFinite(cacheHitPct) && cacheHitPct > 0) {
    return `${base} (${t('usage.cache_pct', { pct: cacheHitPct.toFixed(0) })})`;
  }
  return base;
}

function backendLabel(backend: string): string {
  const map: Record<string, string> = {
    pi: 'Pi',
    codex: 'Codex',
    claude: 'Claude',
    gemini: 'Gemini',
    opencode: 'OpenCode',
    dsh: 'DSH',
    copilot: 'Copilot',
    cursor: 'Cursor',
    qwen: 'Qwen',
    kimi: 'Kimi',
    droid: 'Droid',
    amp: 'Amp',
    goose: 'Goose',
    acp: 'ACP',
    custom: 'Custom',
  };
  return map[backend] || backend;
}

function baseName(raw: string): string {
  const clean = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = clean.split('/').filter(Boolean);
  return parts[parts.length - 1] || raw;
}

function oneLine(raw: string, maxLen = 68): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

function stripContextHeader(prompt: string): string {
  const match = prompt.match(/^\[Attached Context Files[^\]]*\]\r?\n(?:- [^\r\n]*\r?\n)+\r?\n([\s\S]*)$/);
  return match ? match[1].trim() : prompt.trim();
}

/* ==================== Crisp Inline SVG Helpers ==================== */

function createAgyChevron(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('class', 'agy-chevron');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', 'M6 3.75L10.25 8L6 12.25');
  svg.append(p);
  return svg;
}

function createCheckIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', 'M3.5 8.5L6.5 11.5L12.5 5');
  svg.append(p);
  return svg;
}

function createShimmer(content: string | Node, active = true): HTMLElement {
  if (!active) {
    const span = document.createElement('span');
    span.className = 'agy-trigger-label';
    if (typeof content === 'string') span.textContent = content;
    else span.append(content);
    return span;
  }
  const outer = document.createElement('span');
  outer.className = 'animate-shimmer-text';
  const mask = document.createElement('span');
  mask.className = 'shimmer-text-mask';
  const track = document.createElement('span');
  track.className = 'shimmer-text-track';
  const inner = document.createElement('span');
  inner.className = 'shimmer-text-content';
  if (typeof content === 'string') inner.textContent = content;
  else inner.append(content);
  track.append(inner);
  mask.append(track);
  outer.append(mask);
  return outer;
}

function createFileBadge(fileName: string): HTMLElement {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  const span = document.createElement('span');
  span.setAttribute('aria-hidden', 'true');

  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'bmp'].includes(ext)) {
    span.className = 'file-badge file-badge-image';
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.4');
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('x', '2');
    rect.setAttribute('y', '2.5');
    rect.setAttribute('width', '12');
    rect.setAttribute('height', '11');
    rect.setAttribute('rx', '2');
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('cx', '5.7');
    circle.setAttribute('cy', '6');
    circle.setAttribute('r', '1');
    const poly = document.createElementNS(SVG_NS, 'path');
    poly.setAttribute('d', 'M3.5 11.5L6.8 8.3L9.2 10.6L10.8 9L13 11.5');
    svg.append(rect, circle, poly);
    span.append(svg);
    return span;
  }

  if (['html', 'htm', 'xml', 'xhtml', 'svelte', 'vue'].includes(ext)) {
    span.className = 'file-badge file-badge-html';
    span.textContent = '</>';
    return span;
  }

  if (['ts', 'tsx', 'mts', 'cts'].includes(ext)) {
    span.className = 'file-badge file-badge-ts';
    span.textContent = 'TS';
    return span;
  }

  if (['js', 'jsx', 'mjs', 'cjs'].includes(ext)) {
    span.className = 'file-badge file-badge-js';
    span.textContent = 'JS';
    return span;
  }

  if (['py', 'pyi'].includes(ext)) {
    span.className = 'file-badge file-badge-py';
    span.textContent = 'PY';
    return span;
  }

  if (ext === 'rs') {
    span.className = 'file-badge file-badge-rs';
    span.textContent = 'RS';
    return span;
  }

  if (ext === 'go') {
    span.className = 'file-badge file-badge-go';
    span.textContent = 'GO';
    return span;
  }

  if (['md', 'mdx'].includes(ext)) {
    span.className = 'file-badge file-badge-md';
    span.textContent = 'M↓';
    return span;
  }

  if (
    ['css', 'scss', 'less', 'json', 'jsonc', 'java', 'kt', 'swift', 'c', 'cpp', 'h', 'hpp', 'yaml', 'yml', 'toml', 'sh', 'ps1'].includes(ext)
  ) {
    span.className = 'file-badge file-badge-code';
    span.textContent = '{ }';
    return span;
  }

  span.className = 'file-badge file-badge-doc';
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.4');
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', 'M4 2.5h5.5L12.5 5.5v8h-8.5z');
  svg.append(p);
  span.append(svg);
  return span;
}

function createRailStatusIcon(status: JobStatus): HTMLElement {
  const wrap = document.createElement('span');
  wrap.className = 'rail-icon';
  wrap.dataset.status = status;
  wrap.setAttribute('aria-hidden', 'true');

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');

  if (status === 'done') {
    const c = document.createElementNS(SVG_NS, 'circle');
    c.setAttribute('cx', '8');
    c.setAttribute('cy', '8');
    c.setAttribute('r', '5.5');
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', 'M5.6 8.2L7.3 9.8L10.6 6.4');
    svg.append(c, p);
  } else if (status === 'error') {
    const c = document.createElementNS(SVG_NS, 'circle');
    c.setAttribute('cx', '8');
    c.setAttribute('cy', '8');
    c.setAttribute('r', '5.5');
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', 'M6 6L10 10M10 6L6 10');
    svg.append(c, p);
  } else if (status === 'running') {
    const c = document.createElementNS(SVG_NS, 'circle');
    c.setAttribute('cx', '8');
    c.setAttribute('cy', '8');
    c.setAttribute('r', '5.5');
    c.setAttribute('stroke-dasharray', '22 12');
    svg.append(c);
    // Phase-lock rotation to a shared clock so periodic rail re-renders never jump back to 0deg.
    svg.style.animationDelay = `-${Math.round(performance.now() % 850)}ms`;
  } else {
    const c = document.createElementNS(SVG_NS, 'circle');
    c.setAttribute('cx', '8');
    c.setAttribute('cy', '8');
    c.setAttribute('r', '4.5');
    svg.append(c);
  }

  wrap.append(svg);
  return wrap;
}

/* ==================== Structured AGY Step Parsing ==================== */

type StepCategory = 'read' | 'edit' | 'command' | 'search' | 'other';

interface AgyStep {
  key: string;
  category: StepCategory;
  verb: string;
  toolName?: string;
  fileName?: string;
  filePath?: string;
  lineRange?: string;
  diffAdd?: number;
  diffDel?: number;
  summaryText?: string;
  commandText?: string;
  livePhrase: string;
  inputText?: string;
  outputText?: string;
  pending?: boolean;
  isError: boolean;
  tsMs: number;
}

function presentVerb(category: StepCategory, fallback: string): string {
  if (category === 'command') return t('step.running');
  if (category === 'read') return t('step.analyzing');
  if (category === 'edit') return t('step.editing');
  if (category === 'search') return t('step.searching');
  if (fallback === 'Listed' || fallback === t('step.listed')) return t('step.listing');
  return fallback;
}

function prettyJsonIfPossible(raw: string): string {
  if (!raw.startsWith('{') && !raw.startsWith('[')) return raw;
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function countLines(text: string): number {
  if (!text) return 0;
  const normalized = text.replace(/\r\n/g, '\n').replace(/\n$/, '');
  if (!normalized) return 0;
  return normalized.split('\n').length;
}

function extractJsonString(text: string, keys: string[]): string {
  for (const key of keys) {
    const re = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)("|$)`);
    const match = text.match(re);
    if (!match) continue;
    const raw = match[1];
    try {
      return JSON.parse(`"${raw}"`) as string;
    } catch {
      return raw.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  return '';
}

function classifyToolName(toolName: string): 'read' | 'edit' | 'command' | 'search' | 'list' | 'unknown' {
  const n = toolName.trim().toLowerCase();
  if (/^(?:read|read_file|view_file|cat)$/.test(n)) return 'read';
  if (/^(?:edit|write|apply_patch|edit_file|write_file|replace_file)$/.test(n) || /^str_replace/.test(n) || /edit|write|patch|replace|create/.test(n)) return 'edit';
  if (/^(?:bash|shell|sh|powershell|run_command)$/.test(n) || /^exec/.test(n) || /command|terminal/.test(n)) return 'command';
  if (/^(?:grep|find|glob|search|ripgrep|rg)$/.test(n) || /^search/.test(n) || /grep|find|glob/.test(n)) return 'search';
  if (/^(?:ls|list|list_dir)$/.test(n) || /^list/.test(n)) return 'list';
  return 'unknown';
}

function parseStepFromToolCall(ev: StreamEvent, jobIdPrefix = ''): AgyStep {
  const rawTitle = (ev.title || '').trim();
  const cleanTitle = rawTitle.replace(/^Tool call:\s*/i, '').trim();
  const toolName = cleanTitle.toLowerCase();
  const toolKind = classifyToolName(toolName);
  const text = (ev.text || '').trim();
  const key = jobIdPrefix ? `${jobIdPrefix}:s-${ev.seq}` : `s-${ev.seq}`;

  let parsed: Record<string, unknown> | null = null;
  if (text.startsWith('{')) {
    try {
      const val = JSON.parse(text);
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        parsed = val as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
  }

  const pickStr = (keys: string[]): string => {
    if (parsed) {
      for (const k of keys) {
        const v = parsed[k];
        if (typeof v === 'string' && v) return v;
      }
    }
    if (text.startsWith('{')) {
      return extractJsonString(text, keys);
    }
    return '';
  };

  // Command execution
  const rawCmd =
    pickStr(['command', 'CommandLine', 'cmd']) ||
    (toolKind === 'command' && text && !text.startsWith('{') ? text : '');
  const explicitSummary = pickStr([
    'toolSummary',
    'description',
    'summary',
    'title',
    'toolAction',
  ]).trim();
  if (rawCmd || toolKind === 'command') {
    const summarized = summarizeCommandStep(rawCmd, explicitSummary, cleanTitle || 'command');
    return {
      key,
      category: summarized.category,
      verb: summarized.verb,
      toolName,
      fileName: summarized.fileName,
      filePath: summarized.filePath,
      lineRange: summarized.lineRange,
      summaryText: summarized.summaryText,
      commandText: rawCmd || undefined,
      livePhrase: summarized.livePhrase,
      inputText: text || undefined,
      isError: false,
      tsMs: ev.ts_ms,
    };
  }

  // Edit / write operations (also handles clipped JSON or legacy raw-content write text)
  if (toolKind === 'edit') {
    const filePath = pickStr(['path', 'file_path', 'filePath', 'Path']);
    const fname = filePath ? baseName(filePath) : undefined;
    let diffAdd: number | undefined;
    let diffDel: number | undefined;
    // Only compute diffs when JSON.parse succeeded completely
    if (parsed) {
      if (typeof parsed.oldText === 'string' && typeof parsed.newText === 'string') {
        diffDel = countLines(parsed.oldText);
        diffAdd = countLines(parsed.newText);
      } else if (typeof parsed.Target === 'string' && typeof parsed.Replacement === 'string') {
        diffDel = countLines(parsed.Target);
        diffAdd = countLines(parsed.Replacement);
      } else if (Array.isArray(parsed.edits)) {
        let a = 0;
        let d = 0;
        for (const ed of parsed.edits as Array<Record<string, unknown>>) {
          if (typeof ed.oldText === 'string') d += countLines(ed.oldText);
          if (typeof ed.newText === 'string') a += countLines(ed.newText);
          if (typeof ed.Target === 'string') d += countLines(ed.Target);
          if (typeof ed.Replacement === 'string') a += countLines(ed.Replacement);
        }
        if (a > 0 || d > 0) {
          diffAdd = a;
          diffDel = d;
        }
      } else if (typeof parsed.Content === 'string' || typeof parsed.content === 'string') {
        const c = (parsed.Content || parsed.content) as string;
        diffAdd = countLines(c);
        diffDel = 0;
      }
    }
    return {
      key,
      category: 'edit',
      verb: 'Edited',
      toolName,
      fileName: fname,
      filePath: filePath || undefined,
      diffAdd,
      diffDel,
      livePhrase: fname ? `Editing ${fname}…` : 'Editing…',
      inputText: text || undefined,
      isError: false,
      tsMs: ev.ts_ms,
    };
  }

  // Read / analyze file
  const filePath = pickStr(['path', 'file_path', 'filePath', 'Path']);
  if (toolKind === 'read' || (toolKind === 'unknown' && filePath)) {
    const fname = filePath ? baseName(filePath) : undefined;
    const startLine = parsed
      ? (typeof parsed.StartLine === 'number' && parsed.StartLine) ||
        (typeof parsed.start === 'number' && parsed.start) ||
        (typeof parsed.offset === 'number' && parsed.offset) ||
        undefined
      : undefined;
    const endLine = parsed
      ? (typeof parsed.EndLine === 'number' && parsed.EndLine) ||
        (typeof parsed.end === 'number' && parsed.end) ||
        (typeof parsed.limit === 'number' && startLine !== undefined ? startLine + parsed.limit - 1 : undefined)
      : undefined;
    const lineRange =
      startLine !== undefined && endLine !== undefined
        ? `#L${startLine}-${endLine}`
        : startLine !== undefined
          ? `#L${startLine}`
          : undefined;
    return {
      key,
      category: 'read',
      verb: 'Analyzed',
      toolName,
      fileName: fname,
      filePath: filePath || undefined,
      lineRange,
      livePhrase: fname ? `Analyzing ${fname}…` : 'Analyzing…',
      inputText: text || undefined,
      isError: false,
      tsMs: ev.ts_ms,
    };
  }

  // Search / grep
  const pattern = pickStr(['pattern', 'query', 'glob']);
  if (pattern || toolKind === 'search') {
    const patLabel = oneLine(pattern || cleanTitle || toolName, 40);
    const searchPath = filePath && filePath !== '.' ? baseName(filePath) : '';
    const cleanPat =
      pattern && searchPath ? oneLine(`"${patLabel}" in ${searchPath}`, 56) : patLabel;
    return {
      key,
      category: 'search',
      verb: 'Searched',
      toolName,
      summaryText: cleanPat,
      livePhrase: `Searching ${oneLine(cleanPat, 44)}…`,
      inputText: text || undefined,
      isError: false,
      tsMs: ev.ts_ms,
    };
  }

  // Directory listing
  if (toolKind === 'list') {
    const dirLabel = filePath ? baseName(filePath) : '.';
    return {
      key,
      category: 'other',
      verb: 'Listed',
      toolName,
      summaryText: dirLabel,
      livePhrase: `Listing ${dirLabel}…`,
      inputText: text || undefined,
      isError: false,
      tsMs: ev.ts_ms,
    };
  }

  const label = cleanTitle || 'Action';
  const summaryText = text && !text.startsWith('{') ? `${label} ${oneLine(text, 50)}` : label;
  return {
    key,
    category: 'other',
    verb: 'Ran',
    toolName,
    summaryText,
    livePhrase: 'Working…',
    inputText: text || undefined,
    isError: false,
    tsMs: ev.ts_ms,
  };
}

function attachResultToStep(step: AgyStep, ev: StreamEvent): void {
  const title = (ev.title || '').trim();
  const out = (ev.text || '').trim();
  const exitMatch = title.match(/\(exit\s+(-?\d+)\)/i);
  const nonZeroExit = exitMatch ? Number(exitMatch[1]) !== 0 : false;
  const isErr = /^tool error/i.test(title) || /\berror\b/i.test(title) || nonZeroExit;
  step.outputText = out;
  if (isErr) step.isError = true;

  // Recover missing file path from tool result (e.g. Pi clipped edits / legacy write content)
  if ((step.category === 'edit' || step.category === 'read') && !step.fileName && out) {
    const pathMatch =
      out.match(/(?:Successfully (?:wrote to|replaced \d+ block\(s\) in|created)|in)\s+([^\s]+?)\.?$/m) ||
      out.match(/(?:to|in)\s+([A-Za-z]:[\\/][^\s]+|\/[^\s]+)/);
    if (pathMatch?.[1]) {
      const recovered = pathMatch[1].replace(/\.+$/, '');
      step.filePath = recovered;
      step.fileName = baseName(recovered);
    }
  }

  // Extract (+9/-2 lines) from edit tool output when available
  if (step.category === 'edit' && out) {
    const m = out.match(/\(\+(\d+)\s*\/\s*-(\d+)\s*lines?\)/i);
    if (m) {
      step.diffAdd = Number(m[1]);
      step.diffDel = Number(m[2]);
    }
  }
}

function buildGroupSummary(steps: AgyStep[]): string {
  const readPaths = new Set<string>();
  let hasRead = false;
  let commandCount = 0;
  const editPaths = new Set<string>();
  let editStepCount = 0;

  for (const s of steps) {
    if (s.category === 'read' || s.category === 'search' || s.verb === 'Listed') {
      hasRead = true;
      const key = s.filePath ?? s.fileName;
      if (key) readPaths.add(key);
    } else if (s.category === 'command') {
      commandCount += 1;
    } else if (s.category === 'edit') {
      editStepCount += 1;
      const key = s.filePath ?? s.fileName;
      if (key) editPaths.add(key);
    }
  }

  const phrases: string[] = [];
  if (hasRead) {
    if (readPaths.size === 1) phrases.push('explored file');
    else if (readPaths.size > 1) phrases.push('explored files');
    else phrases.push('explored');
  }
  if (commandCount > 0) {
    phrases.push(commandCount === 1 ? 'ran command' : 'ran commands');
  }
  if (editStepCount > 0) {
    const n = editPaths.size > 0 ? editPaths.size : editStepCount;
    phrases.push(n === 1 ? 'edited file' : 'edited files');
  }
  if (phrases.length === 0) return 'Done';
  const joined = phrases.join(', ');
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

function buildRunningLabel(pendingStep: AgyStep | undefined, idleLabel: string): string {
  if (!pendingStep) return idleLabel === 'Thinking' ? 'Thinking' : 'Working';
  if (pendingStep.category === 'command') {
    if (!pendingStep.summaryText) return 'Running command';
    const cleaned = pendingStep.summaryText.replace(/^run\s+/i, '').trim();
    return cleaned ? `Running ${oneLine(cleaned, 48)}` : 'Running command';
  }
  if (pendingStep.category === 'read') {
    return pendingStep.fileName ? `Reading ${pendingStep.fileName}` : 'Reading file';
  }
  if (pendingStep.verb === 'Listed') {
    return pendingStep.summaryText ? `Listing ${pendingStep.summaryText}` : 'Listing directory';
  }
  if (pendingStep.category === 'search') {
    return pendingStep.summaryText ? `Searching ${oneLine(pendingStep.summaryText, 44)}` : 'Searching';
  }
  if (pendingStep.category === 'edit') {
    return 'Editing file';
  }
  return 'Exploring';
}

function updateFadeMasks(node: HTMLElement): void {
  const hasOverflow = node.scrollHeight > node.clientHeight + 2;
  if (!hasOverflow) {
    node.classList.remove('has-top', 'has-bottom');
    return;
  }
  node.classList.toggle('has-top', node.scrollTop > 2);
  node.classList.toggle('has-bottom', node.scrollHeight - node.scrollTop - node.clientHeight > 2);
}

interface CollapsibleOptions {
  key: string;
  defaultOpen: boolean;
  triggerContent: Node[] | ((open: boolean) => Node[]);
  body: HTMLElement;
  maxHeight?: number;
  testId?: string;
  className?: string;
  onToggle?: (open: boolean, contentEl: HTMLDivElement) => void;
  onContentEl?: (contentEl: HTMLDivElement) => void;
}

function buildCollapsible(opts: CollapsibleOptions): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = opts.className ? `agy-collapsible ${opts.className}` : 'agy-collapsible';
  let isOpen = collapsibleState.has(opts.key) ? collapsibleState.get(opts.key)! : opts.defaultOpen;
  wrap.dataset.open = String(isOpen);
  if (opts.testId) wrap.dataset.testid = opts.testId;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'agy-collapsible-trigger';
  trigger.setAttribute('aria-expanded', String(isOpen));

  const renderTrigger = (open: boolean) => {
    const nodes = typeof opts.triggerContent === 'function' ? opts.triggerContent(open) : opts.triggerContent;
    trigger.replaceChildren(...nodes);
  };
  renderTrigger(isOpen);

  const content = document.createElement('div');
  content.className = 'agy-collapsible-content';
  if (opts.maxHeight !== undefined) {
    content.style.maxHeight = `${opts.maxHeight}px`;
  }
  content.hidden = !isOpen;
  content.append(opts.body);

  content.addEventListener('scroll', () => {
    updateFadeMasks(content);
  });

  content.addEventListener('animationend', () => {
    content.classList.remove('is-opening');
  });

  trigger.addEventListener('click', () => {
    isOpen = !isOpen;
    collapsibleState.set(opts.key, isOpen);
    wrap.dataset.open = String(isOpen);
    trigger.setAttribute('aria-expanded', String(isOpen));
    content.hidden = !isOpen;
    if (isOpen) {
      content.classList.add('is-opening');
    } else {
      content.classList.remove('is-opening');
    }
    if (typeof opts.triggerContent === 'function') renderTrigger(isOpen);
    opts.onToggle?.(isOpen, content);
    if (isOpen) {
      requestAnimationFrame(() => updateFadeMasks(content));
    }
    requestAnimationFrame(() => syncScrollButtons());
  });

  wrap.append(trigger, content);
  opts.onContentEl?.(content);
  if (isOpen) {
    requestAnimationFrame(() => updateFadeMasks(content));
  }
  return wrap;
}

/* ==================== Safe Pure-DOM Assistant Prose ==================== */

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

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const h = document.createElement(headingMatch[1].length <= 2 ? 'h3' : 'h4');
      appendInlineFormatted(h, headingMatch[2].trim());
      container.append(h);
      i += 1;
      continue;
    }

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

/* ==================== AGY 3-Level Thread Blocks ==================== */

type ThreadBlock =
  | { kind: 'user'; seq: number; rawLine?: number; tsMs: number; text: string }
  | { kind: 'work'; key: string; steps: AgyStep[]; startMs: number; endMs: number }
  | { kind: 'message'; seq: number; rawLine?: number; tsMs: number; text: string }
  | { kind: 'error'; seq: number; rawLine?: number; text: string };

function isUserPromptEvent(ev: StreamEvent): boolean {
  return (
    ev.kind === 'status' &&
    ev.title === 'User prompt' &&
    Boolean(stripContextHeader(ev.text || '').trim())
  );
}

function buildThreadBlocks(events: StreamEvent[], job: JobDetail): ThreadBlock[] {
  const blocks: ThreadBlock[] = [];
  let currentSteps: AgyStep[] = [];
  let currentKey = '';
  let startMs = job.started_at_ms;
  let endMs = job.started_at_ms;

  const pendingByTool = new Map<string, AgyStep[]>();
  const pendingAll: AgyStep[] = [];

  const removeFromPending = (step: AgyStep) => {
    const allIdx = pendingAll.indexOf(step);
    if (allIdx >= 0) pendingAll.splice(allIdx, 1);
    const tName = step.toolName || '';
    const queue = pendingByTool.get(tName);
    if (queue) {
      const idx = queue.indexOf(step);
      if (idx >= 0) queue.splice(idx, 1);
      if (queue.length === 0) pendingByTool.delete(tName);
    }
  };

  const flushWork = () => {
    if (currentSteps.length === 0) return;
    blocks.push({ kind: 'work', key: currentKey, steps: currentSteps, startMs, endMs });
    currentSteps = [];
    currentKey = '';
  };

  for (const ev of events) {
    // Strictly hide thinking chains
    if (ev.kind === 'thinking') continue;

    if (ev.kind === 'message') {
      const txt = (ev.text || '').trim();
      if (!txt) continue;
      if (currentSteps.length > 0) endMs = Math.max(endMs, ev.ts_ms);
      flushWork();
      blocks.push({ kind: 'message', seq: ev.seq, rawLine: ev.raw_line, tsMs: ev.ts_ms, text: txt });
      continue;
    }

    if (ev.kind === 'error') {
      const txt = (ev.text || ev.title || '').trim();
      if (!txt) continue;
      flushWork();
      blocks.push({ kind: 'error', seq: ev.seq, rawLine: ev.raw_line, text: txt });
      continue;
    }

    if (ev.kind === 'tool_call') {
      if (!currentKey) {
        currentKey = `${job.job_id}:w-${ev.seq}`;
        startMs = ev.ts_ms;
      }
      endMs = Math.max(endMs, ev.ts_ms);
      const step = parseStepFromToolCall(ev, job.job_id);
      currentSteps.push(step);
      const tName = step.toolName || '';
      const q = pendingByTool.get(tName);
      if (q) q.push(step);
      else pendingByTool.set(tName, [step]);
      pendingAll.push(step);
      continue;
    }

    if (ev.kind === 'tool_result') {
      endMs = Math.max(endMs, ev.ts_ms);
      const resToolMatch = (ev.title || '').match(/^Tool\s+(?:result|error):\s*(.+)$/i);
      const resToolName = resToolMatch ? resToolMatch[1].trim().toLowerCase() : '';
      let matched: AgyStep | undefined;
      if (resToolName) {
        const q = pendingByTool.get(resToolName);
        if (q && q.length > 0) matched = q[0];
      }
      if (!matched) {
        matched = pendingAll.find((s) => s.outputText === undefined);
      }
      if (matched) {
        attachResultToStep(matched, ev);
        removeFromPending(matched);
      } else {
        if (!currentKey) {
          currentKey = `${job.job_id}:w-${ev.seq}`;
          startMs = ev.ts_ms;
        }
        const out = (ev.text || '').trim();
        const titleTrim = (ev.title || '').trim();
        // Recognize Codex file_change results as edit steps so changed-files card populates (Codex M26).
        if (/^file changes?$/i.test(titleTrim) && out) {
          const lines = out
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          lines.forEach((line, idx) => {
            const m = line.match(/^(?:add|create|update|modify|edit|delete|remove|change)\s*[:\s]\s*(.+)$/i);
            const fp = (m ? m[1] : line).trim();
            if (!fp) return;
            currentSteps.push({
              key: `${job.job_id}:s-${ev.seq}-${idx}`,
              category: 'edit',
              verb: 'Edited',
              toolName: 'file_change',
              fileName: baseName(fp),
              filePath: fp,
              livePhrase: 'Editing files…',
              outputText: out,
              isError: false,
              tsMs: ev.ts_ms,
            });
          });
        } else {
          const labelTool = resToolMatch ? resToolMatch[1].trim() : (titleTrim || 'step');
          const exitMatch = titleTrim.match(/\(exit\s+(-?\d+)\)/i);
          const nonZeroExit = exitMatch ? Number(exitMatch[1]) !== 0 : false;
          currentSteps.push({
            key: `${job.job_id}:s-${ev.seq}`,
            category: 'other',
            verb: 'Completed',
            summaryText: labelTool,
            livePhrase: 'Working…',
            outputText: out || undefined,
            isError: /^tool error/i.test(titleTrim) || nonZeroExit,
            tsMs: ev.ts_ms,
          });
        }
      }
      continue;
    }

    if (ev.kind === 'stderr') {
      const out = (ev.text || '').trim();
      if (!out) continue;
      if (!currentKey) {
        currentKey = `w-${ev.seq}`;
        startMs = ev.ts_ms;
      }
      endMs = Math.max(endMs, ev.ts_ms);
      currentSteps.push({
        key: `s-${ev.seq}`,
        category: 'other',
        verb: 'Stderr',
        summaryText: oneLine(out, 56),
        livePhrase: 'Working…',
        outputText: out,
        isError: false,
        tsMs: ev.ts_ms,
      });
      continue;
    }

    if (ev.kind === 'status') {
      if (isUserPromptEvent(ev)) {
        const promptTxt = stripContextHeader(ev.text || '');
        if (promptTxt) {
          flushWork();
          blocks.push({
            kind: 'user',
            seq: ev.seq,
            rawLine: ev.raw_line,
            tsMs: ev.ts_ms,
            text: promptTxt,
          });
        }
        continue;
      }
      const t = (ev.title || '').toLowerCase();
      if (t.includes('fallback') || t.includes('worktree')) {
        if (!currentKey) {
          currentKey = `w-${ev.seq}`;
          startMs = ev.ts_ms;
        }
        endMs = Math.max(endMs, ev.ts_ms);
        currentSteps.push({
          key: `s-${ev.seq}`,
          category: 'other',
          verb: ev.title || 'Status',
          summaryText: ev.text ? oneLine(ev.text, 56) : undefined,
          livePhrase: ev.title || 'Working…',
          isError: false,
          tsMs: ev.ts_ms,
        });
      }
    }
  }

  flushWork();
  return blocks;
}

const SHELL_KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done',
  'while', 'until', 'case', 'esac', 'try', 'catch', 'finally', 'function',
]);

function formatPromptPrefix(workdir?: string | null): string {
  if (!workdir || !workdir.trim()) return '$';
  const raw = workdir.trim().replace(/[\\/]+$/, '');
  const sep = raw.includes('\\') ? '\\' : '/';
  const base = raw.split(/[\\/]/).filter(Boolean).pop() || raw;
  const clipped = base.length > 24 ? `${base.slice(0, 23)}…` : base;
  return `…${sep}${clipped} $`;
}

const MAX_SHELL_HIGHLIGHT_CHARS = 8192;

function appendHighlightedShellCommand(container: HTMLElement, command: string): void {
  if (command.length > MAX_SHELL_HIGHLIGHT_CHARS) {
    container.append(document.createTextNode(command));
    return;
  }
  // Disjoint escape branches prevent catastrophic backtracking (ReDoS) on
  // unterminated quotes containing many backslashes.
  const tokenRe = /('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|#[^\n]*|&&|\|\||[;|{}()]|\$[A-Za-z_][A-Za-z0-9_:]*|\$\{[^}]+\}|(?:-[A-Za-z]+|\b\d+(?:\.\d+)?\b)|[^\s;|{}()'"]+|\s+)/g;
  let expectCmd = true;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(command)) !== null) {
    const tok = match[0];
    if (/^\s+$/.test(tok)) {
      container.append(document.createTextNode(tok));
      if (tok.includes('\n')) expectCmd = true;
      continue;
    }
    if (tok === ';' || tok === '&&' || tok === '||' || tok === '|' || tok === '{' || tok === '(') {
      container.append(document.createTextNode(tok));
      expectCmd = true;
      continue;
    }
    if (tok === '}' || tok === ')') {
      container.append(document.createTextNode(tok));
      continue;
    }
    let cls = '';
    if (tok.startsWith('#')) {
      cls = 'sh-comment';
    } else if (tok.startsWith("'") || tok.startsWith('"')) {
      cls = 'sh-str';
      expectCmd = false;
    } else if (tok.startsWith('$')) {
      cls = 'sh-var';
      expectCmd = false;
    } else if (SHELL_KEYWORDS.has(tok.toLowerCase())) {
      cls = 'sh-kw';
      expectCmd = tok.toLowerCase() === 'then' || tok.toLowerCase() === 'do' || tok.toLowerCase() === 'else';
    } else if (/^\d+(?:\.\d+)?$/.test(tok)) {
      cls = 'sh-num';
      expectCmd = false;
    } else if (expectCmd && /^[A-Za-z0-9_./\\:-]+$/.test(tok) && !tok.includes('=')) {
      cls = 'sh-cmd';
      expectCmd = false;
    } else {
      expectCmd = false;
    }
    if (cls) {
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = tok;
      container.append(span);
    } else {
      container.append(document.createTextNode(tok));
    }
  }
}

function createCopyIconSvg(copied = false, size = 15): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (copied) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', 'M5 12.5L9.5 17L19 7');
    svg.append(p);
  } else {
    const r = document.createElementNS(SVG_NS, 'rect');
    r.setAttribute('x', '8.5');
    r.setAttribute('y', '3');
    r.setAttribute('width', '11');
    r.setAttribute('height', '14');
    r.setAttribute('rx', '1.75');
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', 'M5 7v12.25A1.75 1.75 0 0 0 6.75 21H16');
    svg.append(r, p);
  }
  return svg;
}

function createRewindIconSvg(size = 15): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.85');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p1 = document.createElementNS(SVG_NS, 'path');
  p1.setAttribute('d', 'M9 6L5 10L9 14');
  const p2 = document.createElementNS(SVG_NS, 'path');
  p2.setAttribute('d', 'M5.5 10H14.5a4.5 4.5 0 0 1 0 9H8');
  svg.append(p1, p2);
  return svg;
}

function createForkIconSvg(size = 16): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.9');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p1 = document.createElementNS(SVG_NS, 'path');
  p1.setAttribute('d', 'M14.5 20V4.5');
  const p2 = document.createElementNS(SVG_NS, 'path');
  p2.setAttribute('d', 'M11 8L14.5 4.5L18 8');
  const p3 = document.createElementNS(SVG_NS, 'path');
  p3.setAttribute('d', 'M14.5 16.5C14.5 13.7 12.6 12 9.75 12H5.5');
  const p4 = document.createElementNS(SVG_NS, 'path');
  p4.setAttribute('d', 'M9 8.5L5.5 12L9 15.5');
  svg.append(p1, p2, p3, p4);
  return svg;
}

function createTrashIconSvg(size = 13): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.4');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p1 = document.createElementNS(SVG_NS, 'path');
  p1.setAttribute('d', 'M2.75 4.25h10.5');
  const p2 = document.createElementNS(SVG_NS, 'path');
  p2.setAttribute('d', 'M6 4.25V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.25');
  const p3 = document.createElementNS(SVG_NS, 'path');
  p3.setAttribute('d', 'M4.25 4.25l.65 8.5a1.2 1.2 0 0 0 1.2 1.1h3.8a1.2 1.2 0 0 0 1.2-1.1l.65-8.5');
  svg.append(p1, p2, p3);
  return svg;
}

function localizePastVerb(verb: string): string {
  switch (verb) {
    case 'Edited':
      return t('step.edited');
    case 'Analyzed':
      return t('step.analyzed');
    case 'Searched':
      return t('step.searched');
    case 'Listed':
      return t('step.listed');
    case 'Ran':
      return t('step.ran');
    case 'Completed':
      return t('step.completed');
    default:
      return verb;
  }
}

function buildStepRowElement(step: AgyStep, isNew = false, workdir?: string | null): HTMLElement {
  const isFileRow = step.category === 'read' || step.category === 'edit';
  const expandable =
    (Boolean(step.commandText) || !isFileRow) &&
    Boolean(step.commandText || step.inputText || step.outputText);
  const displayVerb = step.pending ? presentVerb(step.category, step.verb) : localizePastVerb(step.verb);

  const row = document.createElement('div');
  row.className = 'agy-step';
  if (step.pending) row.classList.add('is-pending');
  if (isNew) row.classList.add('is-new');

  const head = document.createElement('div');
  head.className = 'agy-step-head';
  if (step.commandText) {
    const hoverCmd = unwrapShellCommand(step.commandText).trim() || step.commandText.trim();
    head.title = hoverCmd.length > 500 ? `${hoverCmd.slice(0, 499).trimEnd()}…` : hoverCmd;
  } else if (step.filePath) {
    head.title = step.filePath;
  }

  const titleInner = document.createElement('span');
  titleInner.className = step.isError ? 'agy-step-title step-error-text' : 'agy-step-title';

  if (step.fileName) {
    const verbSpan = document.createElement('span');
    verbSpan.textContent = displayVerb;
    titleInner.append(verbSpan, createFileBadge(step.fileName));
    const nameSpan = document.createElement('span');
    nameSpan.className = 'agy-step-name';
    nameSpan.textContent = step.fileName;
    titleInner.append(nameSpan);
    if (step.lineRange) {
      const rangeSpan = document.createElement('span');
      rangeSpan.className = 'agy-step-range';
      rangeSpan.textContent = step.lineRange;
      titleInner.append(rangeSpan);
    }
  } else if (isFileRow) {
    titleInner.textContent = t('step.file_action', { verb: displayVerb });
  } else {
    let summary = step.summaryText;
    if (summary && step.pending && step.category === 'command') {
      summary = summary.replace(/^run\s+/i, '').trim() || 'command';
    }
    titleInner.textContent = summary ? `${displayVerb} ${summary}` : displayVerb;
  }

  head.append(step.pending ? createShimmer(titleInner, true) : titleInner);

  if (step.fileName && step.category === 'edit' && (step.diffAdd !== undefined || step.diffDel !== undefined)) {
    const diffWrap = document.createElement('span');
    diffWrap.className = 'agy-diff';
    if (step.diffAdd !== undefined && step.diffAdd > 0) {
      const add = document.createElement('span');
      add.className = 'agy-add';
      add.textContent = `+${step.diffAdd}`;
      diffWrap.append(add);
    }
    if (step.diffDel !== undefined && step.diffDel > 0) {
      const del = document.createElement('span');
      del.className = 'agy-del';
      del.textContent = `-${step.diffDel}`;
      diffWrap.append(del);
    }
    if (diffWrap.childNodes.length > 0) {
      head.append(diffWrap);
    }
  }

  if (!expandable) {
    row.append(head);
    return row;
  }

  let isOpen = openSteps.has(step.key);
  row.dataset.open = String(isOpen);
  head.setAttribute('role', 'button');
  head.setAttribute('tabindex', '0');
  head.setAttribute('aria-expanded', String(isOpen));
  head.append(createAgyChevron());

  const body = document.createElement('div');
  body.className = 'agy-step-body';
  body.hidden = !isOpen;

  const inner = document.createElement('div');
  inner.className = 'agy-step-body-inner';

  const card = document.createElement('div');
  card.className = 'step-terminal-card';

  const secondPart = step.outputText !== undefined
    ? step.outputText
    : step.pending
      ? t('step.working')
      : '';

  let outScroll: HTMLDivElement | null = null;

  if (step.commandText) {
    const cmdBar = document.createElement('div');
    cmdBar.className = secondPart ? 'step-terminal-cmd-bar has-output' : 'step-terminal-cmd-bar';

    const promptEl = document.createElement('span');
    promptEl.className = 'step-terminal-prompt';
    promptEl.textContent = formatPromptPrefix(workdir);

    const cmdPre = document.createElement('pre');
    cmdPre.className = 'step-terminal-cmd-code';
    appendHighlightedShellCommand(cmdPre, step.commandText);

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'step-terminal-copy-btn';
    copyBtn.title = t('action.copy_command');
    copyBtn.setAttribute('aria-label', t('action.copy_command'));
    copyBtn.append(createCopyIconSvg(false));
    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const rawCmd = step.commandText || '';
      if (!rawCmd) return;
      void writeClipboardText(rawCmd).then((ok) => {
        if (!ok) return;
        copyBtn.classList.add('is-copied');
        copyBtn.replaceChildren(createCopyIconSvg(true));
        window.setTimeout(() => {
          copyBtn.classList.remove('is-copied');
          copyBtn.replaceChildren(createCopyIconSvg(false));
        }, 1200);
      });
    });

    cmdBar.append(promptEl, cmdPre, copyBtn);
    card.append(cmdBar);

    if (secondPart) {
      outScroll = document.createElement('div');
      outScroll.className = 'step-terminal-out-scroll';
      const term = document.createElement('pre');
      term.className = 'step-terminal';
      const outSpan = document.createElement('span');
      outSpan.className = 'step-terminal-out';
      outSpan.textContent = secondPart;
      term.append(outSpan);
      outScroll.append(term);
      card.append(outScroll);
    }
  } else {
    const firstPart = step.inputText ? prettyJsonIfPossible(step.inputText) : '';
    outScroll = document.createElement('div');
    outScroll.className = 'step-terminal-out-scroll';
    const term = document.createElement('pre');
    term.className = 'step-terminal';
    if (firstPart) {
      const cmdSpan = document.createElement('span');
      cmdSpan.className = 'step-terminal-cmd';
      cmdSpan.textContent = firstPart;
      term.append(cmdSpan);
      if (secondPart) term.append(document.createTextNode('\n\n'));
    }
    if (secondPart) {
      const outSpan = document.createElement('span');
      outSpan.className = 'step-terminal-out';
      outSpan.textContent = secondPart;
      term.append(outSpan);
    }
    outScroll.append(term);
    card.append(outScroll);
  }

  inner.append(card);
  body.append(inner);

  if (outScroll) {
    const scroller = outScroll;
    scroller.addEventListener('scroll', () => {
      updateFadeMasks(scroller);
    });
  }

  body.addEventListener('animationend', () => {
    body.classList.remove('is-opening');
  });

  const syncOutScroll = () => {
    if (!outScroll) return;
    if (step.pending) outScroll.scrollTop = outScroll.scrollHeight;
    updateFadeMasks(outScroll);
  };

  const toggle = () => {
    isOpen = !isOpen;
    if (isOpen) openSteps.add(step.key);
    else openSteps.delete(step.key);
    row.dataset.open = String(isOpen);
    head.setAttribute('aria-expanded', String(isOpen));
    body.hidden = !isOpen;
    if (isOpen) {
      body.classList.add('is-opening');
      requestAnimationFrame(() => {
        syncOutScroll();
        syncScrollButtons();
      });
    } else {
      body.classList.remove('is-opening');
      requestAnimationFrame(() => syncScrollButtons());
    }
  };

  head.addEventListener('click', toggle);
  head.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggle();
    }
  });

  row.append(head, body);

  if (isOpen) {
    requestAnimationFrame(() => {
      syncOutScroll();
    });
  }

  return row;
}

function buildToolGroupElement(
  block: Extract<ThreadBlock, { kind: 'work' }>,
  job: JobDetail,
  isLiveTail: boolean,
  defaultOpen: boolean,
  idleLabel: string,
  animateNew: boolean,
): HTMLElement {
  let isPending = false;
  let pendingStep: AgyStep | undefined;
  for (const s of block.steps) s.pending = false;

  if (isLiveTail) {
    const lastStep = block.steps.at(-1);
    isPending = Boolean(
      lastStep &&
        lastStep.outputText === undefined &&
        (lastStep.category !== 'other' ||
          (lastStep.key.startsWith('s-') && Boolean(lastStep.inputText))),
    );
    if (lastStep && isPending) {
      lastStep.pending = true;
      pendingStep = lastStep;
    }
  }

  const stepList = document.createElement('div');
  stepList.className = 'agy-step-list';
  for (const step of block.steps) {
    const isNew = animateNew && !renderedStepKeys.has(step.key);
    renderedStepKeys.add(step.key);
    stepList.append(buildStepRowElement(step, isNew, job.workdir));
  }

  if (isLiveTail && !isPending) {
    const tail = document.createElement('div');
    tail.className = 'agy-live-tail';
    tail.append(createShimmer(idleLabel, true));
    stepList.append(tail);
  }

  const liveLabelText = isLiveTail ? buildRunningLabel(pendingStep, idleLabel) : '';
  const summaryLabelText = isLiveTail ? liveLabelText : buildGroupSummary(block.steps);
  const timerMs = Math.max(0, Date.now() - block.startMs);
  const scrollKey = `${job.job_id}:${block.key}`;

  return buildCollapsible({
    key: `group:${block.key}`,
    defaultOpen,
    testId: isLiveTail ? 'tool-group-live' : 'tool-group',
    className: isLiveTail ? 'agy-tool-group is-live' : 'agy-tool-group',
    triggerContent: (open) => {
      const nodes: Node[] = [];
      if (isLiveTail) {
        nodes.push(createShimmer(liveLabelText, !open));
        const timer = document.createElement('span');
        timer.className = 'agy-group-timer';
        timer.dataset.startMs = String(block.startMs);
        timer.textContent = formatGroupTimer(timerMs);
        nodes.push(timer);
      } else {
        const lbl = document.createElement('span');
        lbl.className = 'agy-trigger-label';
        lbl.textContent = summaryLabelText;
        nodes.push(lbl);
      }
      nodes.push(createAgyChevron());
      return nodes;
    },
    body: stepList,
    onContentEl: () => {
      if (isLiveTail && liveScroll.key !== scrollKey) {
        liveScroll.key = scrollKey;
        liveScroll.pinned = true;
        liveScroll.top = 0;
      }
    },
  });
}

function renderChangesBar(job: JobDetail, blocks: ThreadBlock[]): void {
  const isActive = job.status === 'running' || job.status === 'queued';
  const fileMap = new Map<string, { fileName: string; filePath: string; add: number; del: number }>();
  let totalAdd = 0;
  let totalDel = 0;
  for (const block of blocks) {
    if (block.kind !== 'work') continue;
    for (const step of block.steps) {
      if (step.category !== 'edit') continue;
      const key = step.filePath ?? step.fileName;
      if (key) {
        const existing = fileMap.get(key);
        const add = step.diffAdd ?? 0;
        const del = step.diffDel ?? 0;
        if (existing) {
          existing.add += add;
          existing.del += del;
        } else {
          fileMap.set(key, {
            fileName: step.fileName ?? baseName(key),
            filePath: step.filePath ?? key,
            add,
            del,
          });
        }
      }
      totalAdd += step.diffAdd ?? 0;
      totalDel += step.diffDel ?? 0;
    }
  }

  const editCount = fileMap.size;
  const hasWorktree = Boolean(job.worktree);
  if (isActive || (!hasWorktree && editCount === 0)) {
    el.worktreeBar.hidden = true;
    el.wtDiffDetails.hidden = true;
    el.changesCardFiles.hidden = true;
    el.worktreeBar.dataset.open = 'false';
    el.changesCardHeader.setAttribute('aria-expanded', 'false');
    return;
  }

  el.worktreeBar.hidden = false;
  el.detailWorktree.textContent = editCount > 0
    ? (editCount === 1 ? t('worktree.file_changed_singular') : t('worktree.files_changed', { count: editCount }))
    : t('worktree.changes');
  el.detailWorktree.title = job.worktree || '';

  el.changesCardDiff.replaceChildren();
  if (totalAdd > 0 || totalDel > 0) {
    el.changesCardDiff.hidden = false;
    if (totalAdd > 0) {
      const addSpan = document.createElement('span');
      addSpan.className = 'agy-add';
      addSpan.textContent = `+${totalAdd}`;
      el.changesCardDiff.append(addSpan);
    }
    if (totalDel > 0) {
      const delSpan = document.createElement('span');
      delSpan.className = 'agy-del';
      delSpan.textContent = `-${totalDel}`;
      el.changesCardDiff.append(delSpan);
    }
  } else {
    el.changesCardDiff.hidden = true;
  }

  // Build expandable changed files list
  el.changesCardFiles.replaceChildren();
  for (const entry of fileMap.values()) {
    const row = document.createElement('div');
    row.className = 'changes-file-row';
    row.title = entry.filePath;
    row.append(createFileBadge(entry.fileName));
    const nameSpan = document.createElement('span');
    nameSpan.className = 'changes-file-name';
    nameSpan.textContent = entry.fileName;
    row.append(nameSpan);
    if (entry.add > 0 || entry.del > 0) {
      const diffWrap = document.createElement('span');
      diffWrap.className = 'agy-diff';
      if (entry.add > 0) {
        const a = document.createElement('span');
        a.className = 'agy-add';
        a.textContent = `+${entry.add}`;
        diffWrap.append(a);
      }
      if (entry.del > 0) {
        const d = document.createElement('span');
        d.className = 'agy-del';
        d.textContent = `-${entry.del}`;
        diffWrap.append(d);
      }
      row.append(diffWrap);
    }
    el.changesCardFiles.append(row);
  }

  const cardKey = `changes:${job.job_id}`;
  const isOpen = editCount > 0 && (collapsibleState.get(cardKey) ?? false);
  el.worktreeBar.dataset.open = String(isOpen);
  el.changesCardHeader.setAttribute('aria-expanded', String(isOpen));
  el.changesCardFiles.hidden = !isOpen;

  el.wtDiffBtn.hidden = !hasWorktree;
  el.wtApplyBtn.hidden = !hasWorktree;
  el.wtRemoveBtn.hidden = !hasWorktree;
  el.wtApplyBtn.disabled = isActive;
  el.wtApplyBtn.title = isActive
    ? t('worktree.apply_wait_title')
    : t('worktree.apply_title');
}

function updateLiveTimers(job: JobDetail): void {
  const isActive = job.status === 'running' || job.status === 'queued';
  const now = Date.now();
  const groupTimers = el.eventStream.querySelectorAll<HTMLElement>('.agy-group-timer[data-start-ms]');
  for (const timer of groupTimers) {
    const startMs = Number(timer.dataset.startMs);
    if (Number.isFinite(startMs) && startMs > 0) {
      const next = formatGroupTimer(Math.max(0, now - startMs));
      if (timer.textContent !== next) timer.textContent = next;
    }
  }
  const thinkingEl = el.eventStream.querySelector<HTMLElement>('[data-thinking-status]');
  if (thinkingEl) {
    const elapsedStr = formatLiveDuration(job.elapsed_seconds);
    const next =
      job.status === 'queued'
        ? t('step.waiting_slot', { duration: elapsedStr })
        : t('step.thinking_for', { duration: elapsedStr });
    const inner = thinkingEl.querySelector<HTMLElement>('.shimmer-text-content') || thinkingEl;
    if (inner.textContent !== next) inner.textContent = next;
  }
  if (!isActive) {
    const finishTs = job.finished_at_ms ?? job.started_at_ms + job.elapsed_seconds * 1000;
    const tok = formatTokens(job.usage, job.cache_hit_pct, job.backend);
    const ttft = formatTtft(job.ttft_ms);
    const tps = formatTps(job.output_tps);
    const metaTail = [
      job.model || null,
      tok || null,
      ttft ? `TTFT ${ttft}` : null,
      tps || null,
      formatRelativeTime(finishTs),
    ].filter(Boolean);
    const nextMeta = metaTail.join(' · ');
    if (el.responseMetaTail.textContent !== nextMeta) {
      el.responseMetaTail.textContent = nextMeta;
    }
  }
}

interface UserPromptBubbleOptions {
  key: string;
  text: string;
  tsMs: number;
  ctxFiles?: string[];
  rewindBeforeLine?: number | null;
}

function buildUserPromptBubble(opts: UserPromptBubbleOptions): HTMLElement | null {
  const cleanPrompt = opts.text;
  const ctxFiles = Array.isArray(opts.ctxFiles) ? opts.ctxFiles : [];
  if (!cleanPrompt && ctxFiles.length === 0) return null;

  const wrap = document.createElement('div');
  wrap.className = 'user-bubble-wrap';

  const bubble = document.createElement('div');
  bubble.className = 'user-bubble';

  const textEl = document.createElement('div');
  textEl.className = 'user-bubble-text';
  textEl.textContent = cleanPrompt;

  const isExpanded = expandedTurnPrompts.has(opts.key);
  const applyClampState = (expanded: boolean): void => {
    if (expanded) {
      textEl.classList.remove('clamped');
      textEl.classList.add('expanded');
      bubble.setAttribute('data-expandable', 'true');
      bubble.setAttribute('role', 'button');
      bubble.setAttribute('tabindex', '0');
      bubble.setAttribute('aria-expanded', 'true');
    } else {
      textEl.classList.remove('expanded');
      textEl.classList.add('clamped');
      requestAnimationFrame(() => {
        if (expandedTurnPrompts.has(opts.key)) return;
        const overflows = textEl.scrollHeight > textEl.clientHeight + 2;
        if (overflows) {
          textEl.classList.add('clamped');
          bubble.setAttribute('data-expandable', 'true');
          bubble.setAttribute('role', 'button');
          bubble.setAttribute('tabindex', '0');
          bubble.setAttribute('aria-expanded', 'false');
        } else {
          textEl.classList.remove('clamped');
          bubble.removeAttribute('data-expandable');
          bubble.removeAttribute('role');
          bubble.removeAttribute('tabindex');
          bubble.removeAttribute('aria-expanded');
        }
      });
    }
  };
  applyClampState(isExpanded);

  const toggleExpand = (): void => {
    if (bubble.getAttribute('data-expandable') !== 'true') return;
    if (expandedTurnPrompts.has(opts.key)) expandedTurnPrompts.delete(opts.key);
    else expandedTurnPrompts.add(opts.key);
    applyClampState(expandedTurnPrompts.has(opts.key));
  };

  bubble.addEventListener('click', (e) => {
    const sel = window.getSelection?.()?.toString();
    if (sel && sel.length > 0) return;
    if ((e.target as HTMLElement | null)?.closest('.bubble-files')) return;
    toggleExpand();
  });
  bubble.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (bubble.getAttribute('data-expandable') !== 'true') return;
    e.preventDefault();
    toggleExpand();
  });

  bubble.append(textEl);

  if (ctxFiles.length > 0) {
    const foot = document.createElement('div');
    foot.className = 'user-bubble-foot';
    const filesBar = document.createElement('div');
    filesBar.className = 'bubble-files';
    for (const f of ctxFiles) {
      const pill = document.createElement('span');
      pill.className = 'file-pill';
      pill.textContent = baseName(f);
      pill.title = f;
      filesBar.append(pill);
    }
    foot.append(filesBar);
    bubble.append(foot);
  }

  const meta = document.createElement('div');
  meta.className = 'user-bubble-meta';
  meta.setAttribute('role', 'toolbar');
  meta.setAttribute('aria-label', t('action.prompt_actions'));
  const timeSpan = document.createElement('span');
  timeSpan.textContent = formatRelativeTime(opts.tsMs);
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'subtle-action-btn icon-action-btn';
  copyBtn.dataset.tooltip = t('action.copy');
  copyBtn.setAttribute('aria-label', t('action.copy'));
  copyBtn.append(createCopyIconSvg(false));
  copyBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (cleanPrompt) void copyText(cleanPrompt, copyBtn, t('action.copy'));
  });
  meta.append(timeSpan, copyBtn);

  if (typeof opts.rewindBeforeLine === 'number' && opts.rewindBeforeLine >= 1) {
    const targetLine = opts.rewindBeforeLine;
    const rewindBtn = document.createElement('button');
    rewindBtn.type = 'button';
    rewindBtn.className = 'subtle-action-btn icon-action-btn';
    rewindBtn.dataset.tooltip = t('action.undo_to_point');
    rewindBtn.setAttribute('aria-label', t('action.undo_to_point'));
    rewindBtn.append(createRewindIconSvg(15));
    rewindBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void rewindSessionAt(rewindBtn, {
        mode: 'to_line',
        toLine: targetLine,
        restorePrompt: cleanPrompt,
        confirmLabel: t('confirm.undo'),
        hint: t('confirm.undo_hint'),
      });
    });
    meta.append(rewindBtn);
  }

  wrap.append(bubble, meta);
  return wrap;
}

function buildUserBubbleElement(job: JobDetail): HTMLElement | null {
  return buildUserPromptBubble({
    key: job.job_id,
    text: stripContextHeader(job.prompt || job.prompt_preview || ''),
    tsMs: job.started_at_ms,
    ctxFiles: Array.isArray(job.context_files) ? job.context_files : [],
  });
}

function buildTurnActionsBar(options: {
  text: string;
  msgSeq: number;
  tsMs: number;
  canFork: boolean;
}): HTMLElement {
  const bar = document.createElement('div');
  bar.className = 'turn-actions';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', t('action.message_actions'));

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'subtle-action-btn icon-action-btn';
  copyBtn.dataset.tooltip = t('action.copy');
  copyBtn.setAttribute('aria-label', t('action.copy'));
  copyBtn.append(createCopyIconSvg(false));
  copyBtn.addEventListener('click', () => {
    if (options.text) void copyText(options.text, copyBtn, t('action.copy'));
  });
  bar.append(copyBtn);

  if (options.canFork) {
    const forkBtn = document.createElement('button');
    forkBtn.type = 'button';
    forkBtn.className = 'subtle-action-btn icon-action-btn';
    forkBtn.dataset.tooltip = t('action.fork_conversation');
    forkBtn.setAttribute('aria-label', t('action.fork_conversation'));
    forkBtn.append(createForkIconSvg(16));
    forkBtn.addEventListener('click', () => {
      void forkSessionAt(forkBtn, { toSeq: options.msgSeq });
    });
    bar.append(forkBtn);
  }

  if (options.tsMs > 0) {
    const timeEl = document.createElement('span');
    timeEl.className = 'turn-actions-time';
    timeEl.textContent = formatRelativeTime(options.tsMs);
    bar.append(timeEl);
  }

  return bar;
}

function buildErrorCalloutElement(text: string, showRewindBeforeError: boolean): HTMLElement {
  if (!showRewindBeforeError) {
    const errDiv = document.createElement('div');
    errDiv.className = 'error-callout';
    errDiv.textContent = text;
    return errDiv;
  }
  const wrap = document.createElement('div');
  wrap.className = 'error-callout-wrap';
  const errDiv = document.createElement('div');
  errDiv.className = 'error-callout';
  errDiv.textContent = text;
  const actions = document.createElement('div');
  actions.className = 'error-callout-actions';
  const rwBtn = document.createElement('button');
  rwBtn.type = 'button';
  rwBtn.className = 'error-rewind-btn';
  rwBtn.title = t('action.rewind_before_error_title');
  rwBtn.append(createRewindIconSvg(13));
  const lbl = document.createElement('span');
  lbl.textContent = t('action.rewind_before_error');
  rwBtn.append(lbl);
  rwBtn.addEventListener('click', () => {
    void rewindSessionAt(rwBtn, {
      mode: 'before_error',
      confirmLabel: t('confirm.rewind'),
      hint: t('confirm.rewind_error_hint'),
    });
  });
  actions.append(rwBtn);
  wrap.append(errDiv, actions);
  return wrap;
}

interface ParsedTurnSlice {
  user?: Extract<ThreadBlock, { kind: 'user' }>;
  blocks: Array<Exclude<ThreadBlock, { kind: 'user' }>>;
}

function splitBlocksIntoTurns(blocks: ThreadBlock[]): ParsedTurnSlice[] {
  const turns: ParsedTurnSlice[] = [];
  let current: ParsedTurnSlice | null = null;
  for (const block of blocks) {
    if (block.kind === 'user') {
      current = { user: block, blocks: [] };
      turns.push(current);
      continue;
    }
    if (!current) {
      current = { blocks: [] };
      turns.push(current);
    }
    current.blocks.push(block);
  }
  return turns;
}

function appendTurnAssistantNodes(
  target: DocumentFragment | HTMLElement,
  job: JobDetail,
  events: StreamEvent[],
  animateNew: boolean,
  isPrimaryThread = true,
): { blocks: ThreadBlock[]; hasMessage: boolean; hasError: boolean; hasUserBubble: boolean } {
  const isActive = job.status === 'running' || job.status === 'queued';
  const blocks = buildThreadBlocks(events, job);
  const lastRawEvent = events.at(-1);
  const idleLabel = lastRawEvent?.kind === 'thinking' ? 'Thinking' : 'Working';

  const canCliSessionAct =
    isPrimaryThread &&
    !isActive &&
    Boolean(job.session_id) &&
    selectedTranscript?.source === 'cli' &&
    selectedDetail?.job_id === job.job_id;
  const canRewind = canCliSessionAct && Boolean(selectedTranscript?.capabilities.rewind);
  const canFork = canCliSessionAct && Boolean(selectedTranscript?.capabilities.fork);
  const hasTrailingError = Boolean(selectedTranscript?.has_trailing_error);

  let hasMessage = false;
  let hasError = false;
  let hasUserBubble = false;

  const turns = splitBlocksIntoTurns(blocks);
  const hasAnyUserBlock = turns.some((t) => Boolean(t.user));

  // Locate the very last message block across the whole thread so we don't render
  // a duplicate action toolbar right above the bottom #response-actions bar.
  let finalMessageSeq: number | null = null;
  if (isPrimaryThread && !isActive) {
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      if (blocks[i].kind === 'message') {
        finalMessageSeq = (blocks[i] as Extract<ThreadBlock, { kind: 'message' }>).seq;
        break;
      }
    }
  }

  let lastErrorSeq: number | null = null;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    if (blocks[i].kind === 'error') {
      lastErrorSeq = (blocks[i] as Extract<ThreadBlock, { kind: 'error' }>).seq;
      break;
    }
  }

  const renderMessageNode = (
    dest: DocumentFragment | HTMLElement,
    msgBlock: Extract<ThreadBlock, { kind: 'message' }>,
    allowInlineActions: boolean,
  ): void => {
    hasMessage = true;
    dest.append(buildAssistantTurn(msgBlock.text));
    if (allowInlineActions) {
      const isFinalBottomMsg = isPrimaryThread && finalMessageSeq !== null && msgBlock.seq === finalMessageSeq;
      if (!isFinalBottomMsg) {
        dest.append(
          buildTurnActionsBar({
            text: msgBlock.text,
            msgSeq: msgBlock.seq,
            tsMs: msgBlock.tsMs,
            canFork,
          }),
        );
      }
    }
  };

  const renderSingleTurnBody = (
    dest: DocumentFragment | HTMLElement,
    turnBlocks: Array<Exclude<ThreadBlock, { kind: 'user' }>>,
    turnKey: string,
    turnLive: boolean,
    turnDurationSec: number,
    isLastTurn: boolean,
  ): void => {
    if (turnLive) {
      turnBlocks.forEach((block, idx) => {
        if (block.kind === 'work') {
          const isLiveTail = idx === turnBlocks.length - 1;
          dest.append(buildToolGroupElement(block, job, isLiveTail, isLiveTail, idleLabel, animateNew));
        } else if (block.kind === 'message') {
          renderMessageNode(dest, block, false);
        } else if (block.kind === 'error') {
          hasError = true;
          dest.append(buildErrorCalloutElement(block.text, false));
        }
      });

      if (turnBlocks.length === 0) {
        const line = document.createElement('div');
        line.className = 'agy-thinking';
        line.dataset.thinkingStatus = job.status === 'queued' ? 'queued' : 'running';
        const elapsedStr = formatLiveDuration(job.elapsed_seconds);
        line.append(
          createShimmer(
            job.status === 'queued'
              ? t('step.waiting_slot', { duration: elapsedStr })
              : t('step.thinking_for', { duration: elapsedStr }),
            true,
          ),
        );
        dest.append(line);
      }
      return;
    }

    let bodyBlocks = turnBlocks;
    let tailMsgBlock: Extract<ThreadBlock, { kind: 'message' }> | null = null;
    let tailFallbackText: string | null = null;
    let trailingErrors: Array<Extract<ThreadBlock, { kind: 'error' }>> = [];

    // Pull trailing errors out so they render visibly below the collapsed "Worked for …" group
    let cutIdx = bodyBlocks.length;
    while (cutIdx > 0 && bodyBlocks[cutIdx - 1].kind === 'error') {
      cutIdx -= 1;
    }
    if (cutIdx < bodyBlocks.length) {
      trailingErrors = bodyBlocks.slice(cutIdx) as Array<Extract<ThreadBlock, { kind: 'error' }>>;
      bodyBlocks = bodyBlocks.slice(0, cutIdx);
    }

    if (bodyBlocks.length > 0 && bodyBlocks[bodyBlocks.length - 1].kind === 'message') {
      tailMsgBlock = bodyBlocks[bodyBlocks.length - 1] as Extract<ThreadBlock, { kind: 'message' }>;
      bodyBlocks = bodyBlocks.slice(0, -1);
      hasMessage = true;
    } else if (isLastTurn && !hasAnyUserBlock && job.final_output?.trim()) {
      tailFallbackText = job.final_output.trim();
      hasMessage = true;
    }

    if (bodyBlocks.length > 0) {
      const turnBody = document.createElement('div');
      turnBody.className = 'agy-step-list';
      let lastWorkIdx = -1;
      for (let i = bodyBlocks.length - 1; i >= 0; i -= 1) {
        if (bodyBlocks[i].kind === 'work') {
          lastWorkIdx = i;
          break;
        }
      }
      bodyBlocks.forEach((block, idx) => {
        if (block.kind === 'work') {
          turnBody.append(buildToolGroupElement(block, job, false, idx === lastWorkIdx, idleLabel, animateNew));
        } else if (block.kind === 'message') {
          renderMessageNode(turnBody, block, !isActive);
        } else if (block.kind === 'error') {
          hasError = true;
          turnBody.append(buildErrorCalloutElement(block.text, false));
        }
      });

      const workedLbl = document.createElement('span');
      workedLbl.className = 'agy-trigger-label';
      workedLbl.textContent =
        turnDurationSec > 0
          ? t('step.worked_for', { duration: formatWorkedDuration(turnDurationSec) })
          : t('step.worked');

      dest.append(
        buildCollapsible({
          key: turnKey,
          defaultOpen: false,
          testId: 'turn-worked-for',
          triggerContent: [workedLbl, createAgyChevron()],
          body: turnBody,
        }),
      );
    }

    if (tailMsgBlock) {
      renderMessageNode(dest, tailMsgBlock, !isActive);
    } else if (tailFallbackText) {
      dest.append(buildAssistantTurn(tailFallbackText));
    }

    for (const errBlock of trailingErrors) {
      hasError = true;
      const isTrailingRewindTarget =
        isPrimaryThread &&
        canRewind &&
        hasTrailingError &&
        lastErrorSeq !== null &&
        errBlock.seq === lastErrorSeq;
      dest.append(buildErrorCalloutElement(errBlock.text, isTrailingRewindTarget));
    }

    if (isLastTurn && !hasError && job.error?.trim()) {
      hasError = true;
      dest.append(
        buildErrorCalloutElement(
          job.error.trim(),
          isPrimaryThread && canRewind && hasTrailingError,
        ),
      );
    }
  };

  if (hasAnyUserBlock) {
    turns.forEach((turn, idx) => {
      const isLastTurn = idx === turns.length - 1;
      const turnEl = document.createElement('div');
      turnEl.className = 'thread-turn';

      if (turn.user) {
        hasUserBubble = true;
        const rawLine = turn.user.rawLine;
        const canRewindBefore =
          canRewind &&
          typeof rawLine === 'number' &&
          rawLine > 1;
        const bubble = buildUserPromptBubble({
          key: `${job.job_id}:u-${turn.user.seq}`,
          text: turn.user.text,
          tsMs: turn.user.tsMs,
          rewindBeforeLine: canRewindBefore ? rawLine - 1 : null,
        });
        if (bubble) turnEl.append(bubble);
      }

      let durSec = 0;
      const workBlocks = turn.blocks.filter((b): b is Extract<ThreadBlock, { kind: 'work' }> => b.kind === 'work');
      if (workBlocks.length > 0) {
        const minStart = Math.min(...workBlocks.map((b) => b.startMs));
        const maxEnd = Math.max(...workBlocks.map((b) => b.endMs));
        durSec = Math.max(0, Math.round((maxEnd - minStart) / 1000));
      }
      if (durSec === 0 && turns.length === 1) {
        durSec = job.elapsed_seconds;
      }

      renderSingleTurnBody(
        turnEl,
        turn.blocks,
        `turn:${job.job_id}:${turn.user?.seq ?? idx}`,
        isActive && isLastTurn,
        durSec,
        isLastTurn,
      );
      target.append(turnEl);
    });
  } else {
    const singleBlocks = turns[0]?.blocks ?? [];
    renderSingleTurnBody(
      target,
      singleBlocks,
      `turn:${job.job_id}`,
      isActive,
      job.elapsed_seconds,
      true,
    );
  }

  return { blocks, hasMessage, hasError, hasUserBubble };
}

function stripAttachedPlanRef(prompt: string): string {
  return prompt.replace(/^\[Attached Plan:[^\n]*\]\s*\n+/i, '').trim();
}

function promptMatchesActiveTurn(eventText: string, activeClean: string, activeTail: string): boolean {
  const evClean = stripContextHeader(eventText || '').trim();
  if (!evClean) return false;
  if (activeClean && evClean === activeClean) return true;
  if (
    activeTail &&
    activeTail !== activeClean &&
    /^\[Attached Plan\b/i.test(evClean) &&
    (evClean === activeTail || evClean.endsWith(`\n\n${activeTail}`) || evClean.endsWith(`\n${activeTail}`))
  ) {
    return true;
  }
  if (activeTail.length >= 24 && (evClean === activeTail || evClean.endsWith(activeTail))) return true;
  return false;
}

/**
 * When a later turn shares a `session_id` with an earlier terminal CLI-backed turn,
 * reading the earlier turn's native CLI transcript file can include the later turn's
 * prompt, early tool events, and any subsequent live steers. Anchor past the prior
 * turn's completed final_output (when present), guard against file-mtime fallback
 * timestamps, and scan forward to cut at the earliest reliable next-turn boundary.
 */
function trimLeakedActiveTurnEvents(
  priorDetail: JobDetail,
  priorEvents: StreamEvent[],
  nextDetail: JobDetail,
  priorSameSessionCount: number,
  hasMoreBefore = false,
): StreamEvent[] {
  if (!priorEvents.length) return priorEvents;
  if (!priorDetail.session_id || priorDetail.session_id !== nextDetail.session_id) {
    return priorEvents;
  }
  const nextClean = stripContextHeader(nextDetail.prompt || nextDetail.prompt_preview || '').trim();
  const nextTail = stripAttachedPlanRef(nextClean);
  const priorFinishedMs =
    typeof priorDetail.finished_at_ms === 'number' && priorDetail.finished_at_ms > 0
      ? priorDetail.finished_at_ms
      : 0;
  const nextStartedMs =
    typeof nextDetail.started_at_ms === 'number' && nextDetail.started_at_ms > 0
      ? nextDetail.started_at_ms
      : 0;

  const userIndices: number[] = [];
  for (let i = 0; i < priorEvents.length; i += 1) {
    if (isUserPromptEvent(priorEvents[i])) userIndices.push(i);
  }
  if (userIndices.length === 0) return priorEvents;

  // Locate the completed prior turn's own final assistant message (if present in this page).
  // Nothing at or before this index can belong to the subsequent turn.
  // First assess whether per-event timestamps are reliable (native transcripts without
  // per-event timestamps fall back to file mtime, one shared ts_ms across the whole file).
  const nonZeroTs: number[] = [];
  for (const ev of priorEvents) {
    if (typeof ev.ts_ms === 'number' && ev.ts_ms > 0) nonZeroTs.push(ev.ts_ms);
  }
  const allIdenticalTs = nonZeroTs.length >= 2 && nonZeroTs.every((t) => t === nonZeroTs[0]);
  const firstUserTs = priorEvents[userIndices[0]].ts_ms ?? 0;
  const timestampsReliable =
    priorFinishedMs > 0 &&
    !allIdenticalTs &&
    (hasMoreBefore || firstUserTs === 0 || firstUserTs <= priorFinishedMs + 2000);

  let priorFinalIdx = -1;
  const priorFinal = (priorDetail.final_output || '').trim();
  const nextFinal = (nextDetail.final_output || '').trim();
  if (priorFinal && (!nextFinal || priorFinal !== nextFinal)) {
    const finalMsgIndices: number[] = [];
    for (let i = 0; i < priorEvents.length; i += 1) {
      const ev = priorEvents[i];
      if (ev.kind !== 'message') continue;
      const evTs = typeof ev.ts_ms === 'number' && ev.ts_ms > 0 ? ev.ts_ms : 0;
      if (timestampsReliable && evTs > priorFinishedMs) continue;
      const txt = (ev.text || '').trim();
      if (!txt) continue;
      if (txt === priorFinal || (priorFinal.length >= 24 && txt.startsWith(priorFinal.slice(0, 120)))) {
        finalMsgIndices.push(i);
      }
    }
    if (finalMsgIndices.length === 1) {
      priorFinalIdx = finalMsgIndices[0];
    } else if (finalMsgIndices.length > 1) {
      // If Turn 2 leaked an identical assistant message after its own User prompt, do not
      // advance priorFinalIdx past a matching next-turn prompt that follows an earlier match.
      const firstMatch = finalMsgIndices[0];
      const nextPromptAfterFirst = userIndices.find(
        (uIdx) => uIdx > firstMatch && promptMatchesActiveTurn(priorEvents[uIdx].text || '', nextClean, nextTail),
      );
      const bounded =
        nextPromptAfterFirst !== undefined
          ? finalMsgIndices.filter((idx) => idx < nextPromptAfterFirst)
          : finalMsgIndices;
      priorFinalIdx = bounded.length > 0 ? bounded[bounded.length - 1] : finalMsgIndices[0];
    }
  }

  const minEventIdx = priorFinalIdx >= 0 ? priorFinalIdx + 1 : 0;
  const minPromptBoundaryIndex =
    priorFinalIdx >= 0 ? 0 : hasMoreBefore ? 0 : Math.max(1, priorSameSessionCount);

  // Tier 1: Earliest reliable per-event timestamp strictly after priorFinishedMs.
  let tsBoundaryIdx = -1;
  if (timestampsReliable) {
    for (let k = 0; k < userIndices.length; k += 1) {
      const idx = userIndices[k];
      if (idx < minEventIdx) continue;
      const ev = priorEvents[idx];
      const tsMs = typeof ev.ts_ms === 'number' && ev.ts_ms > 0 ? ev.ts_ms : 0;
      if (tsMs > priorFinishedMs && (!nextStartedMs || tsMs >= nextStartedMs - 5000)) {
        tsBoundaryIdx = idx;
        break;
      }
    }
  }

  // Tier 2: Plausible matching prompt boundary (handles equal-ms boundaries before later
  // live steers as well as missing/fallback timestamps).
  const matchingIndices: number[] = [];
  for (let k = 0; k < userIndices.length; k += 1) {
    const idx = userIndices[k];
    if (idx < minEventIdx || k < minPromptBoundaryIndex) continue;
    const ev = priorEvents[idx];
    const tsMs = typeof ev.ts_ms === 'number' && ev.ts_ms > 0 ? ev.ts_ms : 0;
    const plausibleTime =
      !timestampsReliable ||
      tsMs === 0 ||
      tsMs >= priorFinishedMs;
    if (plausibleTime && promptMatchesActiveTurn(ev.text || '', nextClean, nextTail)) {
      matchingIndices.push(idx);
    }
  }
  let promptBoundaryIdx = -1;
  if (matchingIndices.length === 1) {
    if (!(hasMoreBefore && priorFinalIdx < 0 && !timestampsReliable && userIndices.length === 1)) {
      promptBoundaryIdx = matchingIndices[0];
    }
  } else if (matchingIndices.length > 1) {
    promptBoundaryIdx =
      priorFinalIdx >= 0 ? matchingIndices[0] : matchingIndices[matchingIndices.length - 1];
  }

  if (promptBoundaryIdx >= 0 && (tsBoundaryIdx < 0 || promptBoundaryIdx < tsBoundaryIdx)) {
    return priorEvents.slice(0, promptBoundaryIdx);
  }
  if (tsBoundaryIdx >= 0) {
    return priorEvents.slice(0, tsBoundaryIdx);
  }
  return priorEvents;
}

function renderThread(job: JobDetail, force = false): void {
  if (!force && [...armedInlineConfirms.keys()].some((btn) => el.eventStream.contains(btn))) {
    updateLiveTimers(job);
    return;
  }
  const isActive = job.status === 'running' || job.status === 'queued';
  const chain = findChainForJob(job.job_id);
  const isUnifiedCliThread =
    selectedTranscript?.source === 'cli' &&
    Boolean(job.session_id) &&
    chain.every((entry) => entry.session_id === job.session_id);
  const isMultiTurn = chain.length > 1 && !isUnifiedCliThread;
  const priorTurns = isMultiTurn
    ? chain
        .filter((entry) => entry.job_id !== job.job_id)
        .map((entry) => chainTurnCache.get(entry.job_id))
        .filter(
          (
            cached,
          ): cached is {
            detail: JobDetail;
            events: StreamEvent[];
            transcriptSource?: 'cli' | 'plugin';
            hasMoreBefore?: boolean;
          } => Boolean(cached),
        )
    : [];

  const priorSig = priorTurns
    .map(
      (t) =>
        `${t.detail.job_id}:${t.detail.status}:${t.events.length}:${t.detail.final_output?.length ?? 0}:${t.transcriptSource ?? ''}:${t.hasMoreBefore ? 'm' : ''}`,
    )
    .join('|');
  const transcriptSig = `${selectedTranscript?.version ?? ''}:${selectedTranscript?.capabilities.rewind ? 'r' : ''}${selectedTranscript?.capabilities.fork ? 'f' : ''}:${selectedTranscript?.has_trailing_error ? 'e' : ''}:${hasMoreEarlierEvents ? 'm' : ''}`;
  const sig = `${priorSig}||${job.job_id}:${job.status}:${loadedEvents.length}:${job.final_output?.length ?? 0}:${job.error ?? ''}|${transcriptSig}`;
  if (!force && sig === lastRenderedSignature) {
    updateLiveTimers(job);
    return;
  }
  lastRenderedSignature = sig;

  const shouldStick = autoFollow;
  const animateNew = renderedStepKeys.size > 0;
  const frag = document.createDocumentFragment();

  let latestBlocks: ThreadBlock[] = [];
  let hasMessage = false;
  let hasError = false;
  let hasUserBubble = false;

  if (isMultiTurn) {
    // Render all turns of this session vertically inside one continuous conversation thread.
    el.promptBubble.hidden = true;
    const rawTurns: Array<{
      detail: JobDetail;
      events: StreamEvent[];
      isCurrent: boolean;
      transcriptSource?: 'cli' | 'plugin';
      hasMoreBefore?: boolean;
      sameSessionOrdinal: number;
    }> = [];
    const seenSessionOrdinals = new Map<string, number>();
    for (const entry of chain) {
      const sid = entry.session_id || '';
      const ordinal = sid ? (seenSessionOrdinals.get(sid) ?? 0) + 1 : 0;
      if (sid) seenSessionOrdinals.set(sid, ordinal);
      if (entry.job_id === job.job_id) {
        rawTurns.push({
          detail: job,
          events: loadedEvents,
          isCurrent: true,
          transcriptSource: selectedTranscript?.source,
          hasMoreBefore: hasMoreEarlierEvents,
          sameSessionOrdinal: ordinal,
        });
      } else {
        const cached = chainTurnCache.get(entry.job_id);
        if (cached) {
          rawTurns.push({
            detail: cached.detail,
            events: cached.events,
            isCurrent: false,
            transcriptSource: cached.transcriptSource,
            hasMoreBefore: cached.hasMoreBefore,
            sameSessionOrdinal: ordinal,
          });
        }
      }
    }
    // Only collapse an earlier prior turn into a strictly later CLI-backed prior turn
    // of the same session_id (never drop a newer plugin-backed turn that follows it).
    const latestCliPriorIndexBySession = new Map<string, number>();
    rawTurns.forEach((turn, index) => {
      if (!turn.isCurrent && turn.transcriptSource === 'cli' && turn.detail.session_id) {
        latestCliPriorIndexBySession.set(turn.detail.session_id, index);
      }
    });
    const keptTurns = rawTurns.filter((turn, index) => {
      if (turn.isCurrent || !turn.detail.session_id) return true;
      const latestCliIdx = latestCliPriorIndexBySession.get(turn.detail.session_id);
      return latestCliIdx === undefined || index >= latestCliIdx;
    });
    const orderedTurns = keptTurns.map((turn, index) => {
      if (!turn.isCurrent && turn.transcriptSource === 'cli' && turn.detail.session_id) {
        const nextSameSession = keptTurns
          .slice(index + 1)
          .find((candidate) => candidate.detail.session_id === turn.detail.session_id);
        if (nextSameSession) {
          return {
            ...turn,
            events: trimLeakedActiveTurnEvents(
              turn.detail,
              turn.events,
              nextSameSession.detail,
              turn.sameSessionOrdinal || 1,
              Boolean(turn.hasMoreBefore),
            ),
          };
        }
      }
      return turn;
    });
    for (const turn of orderedTurns) {
      const turnEl = document.createElement('div');
      turnEl.className = 'thread-turn';
      const turnHasUserEvents = turn.events.some(isUserPromptEvent);
      if (!turnHasUserEvents) {
        const bubble = buildUserBubbleElement(turn.detail);
        if (bubble) turnEl.append(bubble);
      }
      const outcome = appendTurnAssistantNodes(
        turnEl,
        turn.detail,
        turn.events,
        turn.isCurrent && animateNew,
        turn.isCurrent,
      );
      if (turn.isCurrent) {
        latestBlocks = outcome.blocks;
        hasMessage = outcome.hasMessage;
        hasError = outcome.hasError;
      }
      frag.append(turnEl);
    }
  } else {
    const outcome = appendTurnAssistantNodes(frag, job, loadedEvents, animateNew, true);
    latestBlocks = outcome.blocks;
    hasMessage = outcome.hasMessage;
    hasError = outcome.hasError;
    hasUserBubble = outcome.hasUserBubble;

    const cleanPrompt = stripContextHeader(job.prompt || job.prompt_preview || '');
    const ctxFiles = Array.isArray(job.context_files) ? job.context_files : [];
    const totalUserPrompts = (selectedTranscript?.rewind_points ?? []).filter((p) => p.kind === 'user').length;
    el.promptBubble.hidden =
      hasUserBubble ||
      (hasMoreEarlierEvents && totalUserPrompts > 1) ||
      (!cleanPrompt && ctxFiles.length === 0);
  }

  el.eventStream.replaceChildren(frag);
  renderChangesBar(job, latestBlocks);

  // Quiet AGY message action bar below finished response (hidden while still running)
  el.responseActions.hidden = isActive || (!hasMessage && !hasError);
  updateLiveTimers(job);

  if (shouldStick) {
    scrollToBottom(false);
  } else {
    syncScrollButtons();
  }
}

/* ==================== Right Rail Grouping (Active / Recent) ==================== */

function matchesSearch(job: JobSummary): boolean {
  if (!searchQuery) return true;
  const hay = [
    job.agent_name,
    job.label,
    job.job_id,
    job.model,
    job.backend,
    job.harness_id,
    job.role,
    job.conversation_title,
    job.conversation_id,
    job.workdir,
    job.last_activity,
    job.prompt_preview,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hay.includes(searchQuery);
}

function isNearBottom(node: HTMLElement): boolean {
  return node.scrollHeight - node.scrollTop - node.clientHeight < 48;
}

function syncScrollButtons(direction?: 'up' | 'down'): void {
  const pane = el.timelinePane;
  updateFadeMasks(pane);
  const scrollable = pane.scrollHeight > pane.clientHeight + 24;
  const nearBottom = !scrollable || isNearBottom(pane);
  if (nearBottom) {
    smoothScrollLockUntil = 0;
  }
  if (Date.now() < smoothScrollLockUntil) {
    autoFollow = true;
    el.jumpBottomBtn.hidden = true;
    el.jumpTopBtn.hidden = true;
    return;
  }
  autoFollow = nearBottom;
  el.jumpBottomBtn.hidden = autoFollow;
  if (!scrollable || pane.scrollTop <= 48) {
    el.jumpTopBtn.hidden = true;
  } else if (direction === 'up') {
    el.jumpTopBtn.hidden = false;
  } else if (direction === 'down') {
    el.jumpTopBtn.hidden = true;
  }
}

function scrollToTop(smooth = false): void {
  if (smooth && typeof el.timelinePane.scrollTo === 'function') {
    smoothScrollLockUntil = Date.now() + 700;
    el.timelinePane.scrollTo({ top: 0, behavior: 'smooth' });
  } else {
    smoothScrollLockUntil = 0;
    el.timelinePane.scrollTop = 0;
  }
  lastTimelineScrollTop = 0;
  el.jumpTopBtn.hidden = true;
  syncScrollButtons();
}

function scrollToBottom(smooth = false): void {
  if (smooth && typeof el.timelinePane.scrollTo === 'function') {
    smoothScrollLockUntil = Date.now() + 700;
    el.timelinePane.scrollTo({ top: el.timelinePane.scrollHeight, behavior: 'smooth' });
  } else {
    smoothScrollLockUntil = 0;
    el.timelinePane.scrollTop = el.timelinePane.scrollHeight;
  }
  lastTimelineScrollTop = el.timelinePane.scrollTop;
  autoFollow = true;
  el.jumpBottomBtn.hidden = true;
  el.jumpTopBtn.hidden = true;
  updateFadeMasks(el.timelinePane);
}

const MASKED_ENV_VALUE = '••••••••';

const LONG_RPC_TOOLS = new Set([
  'app_probe_harnesses',
  'app_discover_models',
  'app_worktree_action',
  'app_collab_join_session',
]);

async function callAppTool<T>(
  name: string,
  args: Record<string, unknown> = {},
  options?: { onError?: (msg: string) => void },
): Promise<T | null> {
  const timeoutMs = LONG_RPC_TOOLS.has(name) ? 35000 : 10000;
  let timer: number | null = null;
  const reportError = (msg: string): void => {
    if (options?.onError) {
      options.onError(msg);
      return;
    }
    if (activeTab === 'settings') showBanner(msg, 'error');
    else if (activeTab === 'workers' && name !== 'app_list_jobs' && name !== 'app_get_job') {
      showSteerFeedback(msg, 'error');
    } else {
      announce(msg);
    }
  };
  try {
    const result = await Promise.race([
      app.callServerTool({ name, arguments: args }),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => {
          reject(new Error(`${name} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
    if (result?.isError) {
      const errText = result.content?.find((b) => b.type === 'text');
      const msg = errText && 'text' in errText ? String(errText.text) : `${name} failed`;
      reportError(msg);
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
    const msg = err instanceof Error ? err.message : String(err);
    reportError(msg);
    return null;
  } finally {
    if (timer !== null) window.clearTimeout(timer);
  }
}

let collabGroups: CollabGroupView[] = [];
let collabActiveCount = 0;
let collabUnsettledCount = 0;
let collabBgPollTick = 0;
let selectedCollabGroupId: string | null = null;
let selectedCollabGroup: CollabGroupView | null = null;
let collabLoadedGroupId: string | null = null;
let selectedCollabMessages: CollabMessageView[] = [];
let collabLastSeq = 0;
let collabLastStateRevision = -1;
let collabLoadingGroupId: string | null = null;
let collabLastGroupListSig = '';
let collabLastDetailSig = '';
const collabExpandedPeerFiles = new Set<string>();
interface CollabDraft {
  to: string;
  kind: string;
  subject: string;
  body: string;
  version: number;
}
const collabDraftsByGroup = new Map<string, CollabDraft>();
const collabSubmittingGroups = new Set<string>();
let collabDraftSeq = 0;
let collabFeedbackTimer: number | null = null;

function saveCurrentCollabDraft(groupId: string | null): void {
  if (!groupId || groupId !== collabLoadedGroupId) return;
  const existing = collabDraftsByGroup.get(groupId);
  const to = el.collabToSelect.value || 'all';
  const kind = el.collabKindSelect.value || 'note';
  const subject = el.collabSubjectInput.value;
  const body = el.collabBodyInput.value;
  if (
    existing &&
    existing.to === to &&
    existing.kind === kind &&
    existing.subject === subject &&
    existing.body === body
  ) {
    return;
  }
  collabDraftsByGroup.set(groupId, { to, kind, subject, body, version: ++collabDraftSeq });
}

function restoreCollabDraft(groupId: string, group: CollabGroupView): void {
  const draft = collabDraftsByGroup.get(groupId);
  const validTo =
    draft?.to && (draft.to === 'all' || group.peers.some((p) => p.handle === draft.to))
      ? draft.to
      : 'all';
  el.collabToSelect.value = validTo;
  el.collabKindSelect.value = draft?.kind || 'note';
  el.collabSubjectInput.value = draft?.subject || '';
  el.collabBodyInput.value = draft?.body || '';
}

function setCollabComposerEnabled(enabled: boolean): void {
  el.collabToSelect.disabled = !enabled;
  el.collabKindSelect.disabled = !enabled;
  el.collabSubjectInput.disabled = !enabled;
  el.collabBodyInput.disabled = !enabled;
  el.collabSendBtn.disabled = !enabled;
}

function showCollabFeedback(msg: string, tone: 'info' | 'success' | 'error' = 'info'): void {
  if (collabFeedbackTimer !== null) {
    window.clearTimeout(collabFeedbackTimer);
    collabFeedbackTimer = null;
  }
  el.collabFeedback.textContent = msg;
  el.collabFeedback.dataset.tone = tone;
  el.collabFeedbackRow.hidden = false;
  announce(msg);
  if (tone !== 'error') {
    collabFeedbackTimer = window.setTimeout(() => {
      el.collabFeedbackRow.hidden = true;
    }, 4000);
  }
}

function collabKindLabel(kind: string): string {
  switch (kind) {
    case 'question': return t('collab.kind_question');
    case 'answer': return t('collab.kind_answer');
    case 'handoff': return t('collab.kind_handoff');
    case 'review_finding': return t('collab.kind_review_finding');
    case 'blocker': return t('collab.kind_blocker');
    case 'decision': return t('collab.kind_decision');
    default: return t('collab.kind_note');
  }
}

function collabStatusLabel(status: string): string {
  switch (status) {
    case 'active': return t('collab.status_active');
    case 'closed': return t('collab.status_closed');
    case 'standby': return t('collab.status_standby');
    case 'transitioning': return t('collab.status_transitioning');
    default: return status;
  }
}

function updateCollabBadge(): void {
  el.collabTabBadge.textContent = String(collabActiveCount);
  el.collabTabBadge.hidden = collabActiveCount === 0;
}

function collabGroupDisplayName(group: CollabGroupView, fallback: 'id' | 'default' = 'id'): string {
  const custom = group.title?.trim();
  if (custom) return custom;
  const conv = group.conversation_title?.trim();
  if (conv) return conv;
  return fallback === 'default' ? t('collab.group_default_title') : group.group_id;
}

function renderCollabGroupList(): void {
  el.collabGroupsCount.textContent = String(collabGroups.length);
  el.collabEmptyList.hidden = collabGroups.length > 0;
  const sig = JSON.stringify([
    effectiveLocaleSource(),
    selectedCollabGroupId,
    collabGroups.map((g) => [
      g.group_id,
      g.title ?? '',
      g.conversation_title ?? '',
      g.status,
      Boolean(g.archived),
      g.peers.length,
      g.message_count,
      Boolean(g.relay_enabled),
      Boolean(g.settled),
    ]),
  ]);
  if (sig === collabLastGroupListSig) return;
  collabLastGroupListSig = sig;
  const focusedGroupId = (document.activeElement as HTMLElement | null)?.dataset?.groupId ?? null;
  el.collabGroupList.replaceChildren();
  for (const group of collabGroups) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'collab-group-item';
    btn.dataset.groupId = group.group_id;
    btn.setAttribute('aria-current', String(group.group_id === selectedCollabGroupId));

    const top = document.createElement('span');
    top.className = 'collab-group-item-top';
    const title = document.createElement('span');
    title.className = 'collab-group-item-title';
    title.textContent = collabGroupDisplayName(group, 'id');
    const status = document.createElement('span');
    status.className = 'collab-status-pill';
    status.dataset.status = group.status;
    status.textContent = group.archived ? t('collab.status_archived') : collabStatusLabel(group.status);
    top.append(title, status);

    const meta = document.createElement('span');
    meta.className = 'collab-group-item-meta mono';
    const peersPart = document.createElement('span');
    peersPart.textContent = t('collab.group_peers_count', { count: group.peers.length });
    const msgsPart = document.createElement('span');
    msgsPart.textContent = t('collab.group_messages_count', { count: group.message_count });
    meta.append(peersPart, msgsPart);
    if (group.relay_enabled) {
      const relay = document.createElement('span');
      relay.textContent = t('collab.relay_badge');
      meta.append(relay);
    }

    btn.append(top, meta);
    btn.addEventListener('click', () => {
      void selectCollabGroup(group.group_id);
    });
    li.append(btn);
    el.collabGroupList.append(li);
    if (focusedGroupId && focusedGroupId === group.group_id) btn.focus();
  }
}

function renderCollabDetail(): void {
  const group = selectedCollabGroup;
  if (!group) {
    collabLastDetailSig = '';
    el.collabDetailEmpty.hidden = false;
    el.collabDetailBody.hidden = true;
    setCollabComposerEnabled(false);
    return;
  }
  el.collabDetailEmpty.hidden = true;
  el.collabDetailBody.hidden = false;

  const isLoadedGroup = collabLoadedGroupId === group.group_id;
  const isSubmitting = collabSubmittingGroups.has(group.group_id);
  const canPost = isLoadedGroup && group.status === 'active' && !group.archived && !isSubmitting;
  el.collabComposerDock.hidden = group.status !== 'active' || Boolean(group.archived);
  setCollabComposerEnabled(canPost);

  const detailSig = JSON.stringify([
    effectiveLocaleSource(),
    group.group_id,
    group.title ?? '',
    group.conversation_title ?? '',
    group.status,
    Boolean(group.archived),
    Boolean(group.settled),
    Boolean(group.relay_enabled),
    group.state_revision ?? -1,
    armedInlineConfirms.has(el.collabCloseGroupBtn),
    isLoadedGroup,
    group.peers.map((p) => [
      p.handle, p.status, p.role, p.backend, p.model, p.workspace_isolation,
      Boolean(p.waiting), p.wake_count ?? 0, p.max_wake_rounds ?? 0,
      p.unacked_count ?? 0, p.last_wake_error ?? '', p.current_job_id ?? '',
      p.changed_files_count ?? -1, p.changed_files ?? [],
    ]),
    selectedCollabMessages.map((m) => [
      m.seq, m.from, m.to, m.kind, m.subject, m.body, m.createdAtMs, m.recipients,
    ]),
  ]);
  if (detailSig === collabLastDetailSig) return;
  collabLastDetailSig = detailSig;

  el.collabGroupTitle.textContent = collabGroupDisplayName(group, 'default');
  el.collabGroupIdBtn.textContent = group.group_id;
  el.collabGroupStatus.dataset.status = group.status;
  el.collabGroupStatus.textContent = group.archived ? t('collab.status_archived') : collabStatusLabel(group.status);

  if (group.relay_enabled) {
    el.collabGroupRelayPill.textContent = group.settled ? t('collab.relay_settled') : t('collab.relay_active');
    el.collabGroupRelayPill.hidden = false;
  } else {
    el.collabGroupRelayPill.hidden = true;
  }

  const closeArmed = armedInlineConfirms.has(el.collabCloseGroupBtn);
  const isActiveLive = group.status === 'active' && !group.archived;
  el.collabAddPeerBtn.hidden = !isActiveLive || currentConfig?.policy?.collabMode === 'off';
  if (!closeArmed) {
    el.collabCloseGroupBtn.hidden = !isActiveLive;
  }

  el.collabPeersMeta.textContent = t('collab.group_peers_count', { count: group.peers.length });
  el.collabPeersGrid.replaceChildren();
  for (const peer of group.peers) {
    const card = document.createElement('div');
    card.className = 'collab-peer-card';

    const top = document.createElement('div');
    top.className = 'collab-peer-top';
    const handle = document.createElement('span');
    handle.className = 'collab-peer-handle mono';
    handle.textContent = `@${peer.handle}`;
    const status = document.createElement('span');
    status.className = 'collab-status-pill';
    status.dataset.status = peer.status;
    status.textContent = collabStatusLabel(peer.status);
    top.append(handle, status);
    card.append(top);

    const meta = document.createElement('div');
    meta.className = 'collab-peer-meta';
    const roleTag = document.createElement('span');
    roleTag.className = 'collab-peer-tag';
    roleTag.textContent = peer.role === 'advisor' ? t('rail.role_advisor') : t('rail.role_exec');
    const modelTag = document.createElement('span');
    modelTag.className = 'collab-peer-tag mono';
    modelTag.textContent = `${backendLabel(peer.backend)}${peer.model ? ` · ${peer.model}` : ''}`;
    const wsTag = document.createElement('span');
    wsTag.className = 'collab-peer-tag';
    wsTag.textContent = peer.workspace_isolation === 'worktree' ? t('collab.workspace_worktree') : t('collab.workspace_shared');
    meta.append(roleTag, modelTag, wsTag);

    if (peer.waiting) {
      const waitTag = document.createElement('span');
      waitTag.className = 'collab-peer-tag';
      waitTag.textContent = t('collab.waiting_tag');
      meta.append(waitTag);
    }
    if ((peer.max_wake_rounds ?? 0) > 0 || peer.standby) {
      const wakeTag = document.createElement('span');
      wakeTag.className = 'collab-peer-tag mono';
      wakeTag.textContent = t('collab.wake_rounds', {
        used: peer.wake_count ?? 0,
        max: peer.max_wake_rounds ?? 0,
      });
      if (peer.wake_on?.length) {
        wakeTag.title = `wake_on: ${peer.wake_on.join(', ')}`;
      }
      meta.append(wakeTag);
    }
    card.append(meta);

    if (peer.changed_files && peer.changed_files.length > 0) {
      const detailsKey = `${group.group_id}:${peer.handle}`;
      const details = document.createElement('details');
      details.className = 'collab-peer-files';
      details.open = collabExpandedPeerFiles.has(detailsKey);
      details.addEventListener('toggle', () => {
        if (details.open) collabExpandedPeerFiles.add(detailsKey);
        else collabExpandedPeerFiles.delete(detailsKey);
      });
      const summary = document.createElement('summary');
      summary.textContent = t('collab.changed_files_count', { count: peer.changed_files_count ?? peer.changed_files.length });
      const ul = document.createElement('ul');
      ul.className = 'collab-peer-files-list mono';
      for (const file of peer.changed_files.slice(0, 20)) {
        const li = document.createElement('li');
        li.textContent = `[${file.status}] ${file.path}`;
        ul.append(li);
      }
      details.append(summary, ul);
      card.append(details);
    }

    if (peer.last_wake_error) {
      const err = document.createElement('div');
      err.className = 'collab-peer-error';
      err.textContent = peer.last_wake_error;
      card.append(err);
    }

    const actions = document.createElement('div');
    actions.className = 'collab-peer-actions';
    const unacked = document.createElement('span');
    unacked.className = 'muted';
    unacked.style.fontSize = '11px';
    unacked.textContent = (peer.unacked_count ?? 0) > 0
      ? t('collab.unacked_count', { count: peer.unacked_count ?? 0 })
      : '';
    actions.append(unacked);
    if (peer.current_job_id) {
      const viewBtn = document.createElement('button');
      viewBtn.type = 'button';
      viewBtn.className = 'ghost-btn compact-btn';
      viewBtn.textContent = t('collab.view_worker');
      const targetJobId = peer.current_job_id;
      viewBtn.addEventListener('click', () => {
        switchTab('workers');
        void selectJob(targetJobId);
      });
      actions.append(viewBtn);
    }
    card.append(actions);
    el.collabPeersGrid.append(card);
  }

  el.collabMessagesMeta.textContent = t('collab.group_messages_count', { count: selectedCollabMessages.length });
  el.collabMessagesEmpty.hidden = selectedCollabMessages.length > 0;
  el.collabMessageList.replaceChildren();
  for (const msg of selectedCollabMessages) {
    const li = document.createElement('li');
    li.className = 'collab-message-card';

    const head = document.createElement('div');
    head.className = 'collab-message-head';
    const seq = document.createElement('span');
    seq.className = 'mono muted';
    seq.textContent = `#${msg.seq}`;
    const route = document.createElement('span');
    route.className = 'collab-message-route mono';
    route.textContent = `@${msg.from} → @${msg.to}`;
    const kind = document.createElement('span');
    kind.className = 'collab-kind-pill';
    kind.dataset.kind = msg.kind;
    kind.textContent = collabKindLabel(msg.kind);
    const time = document.createElement('span');
    time.className = 'collab-message-time';
    time.textContent = formatRelativeTimeLocalized(msg.createdAtMs);
    head.append(seq, route, kind, time);
    li.append(head);

    if (msg.subject) {
      const subj = document.createElement('div');
      subj.className = 'collab-message-subject';
      subj.textContent = msg.subject;
      li.append(subj);
    }

    const body = document.createElement('pre');
    body.className = 'collab-message-body';
    body.textContent = msg.body;
    li.append(body);

    const recipients = Object.entries(msg.recipients || {});
    if (recipients.length > 0) {
      const row = document.createElement('div');
      row.className = 'collab-recipient-pills mono';
      for (const [handle, state] of recipients) {
        const pill = document.createElement('span');
        pill.className = 'collab-recipient-pill';
        pill.textContent = `@${handle}: ${state.routing}/${state.observation}`;
        row.append(pill);
      }
      li.append(row);
    }
    el.collabMessageList.append(li);
  }

  if (canPost) {
    const prevTo = el.collabToSelect.value;
    el.collabToSelect.replaceChildren();
    const allOpt = document.createElement('option');
    allOpt.value = 'all';
    allOpt.textContent = t('collab.recipient_all');
    el.collabToSelect.append(allOpt);
    for (const peer of group.peers) {
      const opt = document.createElement('option');
      opt.value = peer.handle;
      opt.textContent = `@${peer.handle}`;
      el.collabToSelect.append(opt);
    }
    const desiredTo = prevTo && (prevTo === 'all' || group.peers.some((p) => p.handle === prevTo))
      ? prevTo
      : (collabDraftsByGroup.get(group.group_id)?.to ?? 'all');
    el.collabToSelect.value =
      desiredTo === 'all' || group.peers.some((p) => p.handle === desiredTo) ? desiredTo : 'all';
  }
}

async function loadCollabGroups(refreshSelected = false): Promise<void> {
  const data = await callAppTool<{
    groups?: CollabGroupView[];
    active_count?: number;
  }>('app_list_collab_groups', {});
  if (!data?.groups) return;
  collabGroups = data.groups;
  collabActiveCount = typeof data.active_count === 'number'
    ? data.active_count
    : collabGroups.filter((g) => g.status === 'active').length;
  collabUnsettledCount = collabGroups.filter((g) => g.status === 'active' && g.settled !== true).length;
  updateCollabBadge();
  if (activeTab === 'collab') {
    if (!selectedCollabGroupId && collabGroups.length > 0) {
      selectedCollabGroupId = collabGroups[0].group_id;
      collabLoadedGroupId = null;
      collabLastSeq = 0;
      collabLastStateRevision = -1;
      selectedCollabMessages = [];
      setCollabComposerEnabled(false);
    } else if (selectedCollabGroupId && !collabGroups.some((g) => g.group_id === selectedCollabGroupId)) {
      saveCurrentCollabDraft(selectedCollabGroupId);
      selectedCollabGroupId = collabGroups[0]?.group_id ?? null;
      collabLoadedGroupId = null;
      selectedCollabGroup = null;
      selectedCollabMessages = [];
      collabLastSeq = 0;
      collabLastStateRevision = -1;
      setCollabComposerEnabled(false);
    }
    renderCollabGroupList();
    if (refreshSelected && selectedCollabGroupId) {
      await loadSelectedCollabGroup();
    } else if (!selectedCollabGroupId) {
      renderCollabDetail();
    }
  }
}

async function selectCollabGroup(groupId: string): Promise<void> {
  if (selectedCollabGroupId !== groupId) {
    saveCurrentCollabDraft(selectedCollabGroupId);
    selectedCollabGroupId = groupId;
    collabLoadedGroupId = null;
    selectedCollabGroup = collabGroups.find((g) => g.group_id === groupId) ?? null;
    selectedCollabMessages = [];
    collabLastSeq = 0;
    collabLastStateRevision = -1;
    collabLastDetailSig = '';
    setCollabComposerEnabled(false);
    disarmInlineConfirm(el.collabCloseGroupBtn);
  }
  renderCollabGroupList();
  renderCollabDetail();
  await loadSelectedCollabGroup(true);
}

async function loadSelectedCollabGroup(forceReset = false): Promise<void> {
  const groupId = selectedCollabGroupId;
  if (!groupId || collabLoadingGroupId === groupId) return;
  collabLoadingGroupId = groupId;
  try {
    const listEntry = collabGroups.find((g) => g.group_id === groupId);
    const stateRevChanged =
      !forceReset &&
      listEntry?.state_revision !== undefined &&
      listEntry.state_revision !== collabLastStateRevision;
    const afterSeq = forceReset || stateRevChanged ? 0 : collabLastSeq;
    const data = await callAppTool<{
      group?: CollabGroupView;
      messages?: CollabMessageView[];
    }>('app_get_collab_group', { group_id: groupId, after_seq: afterSeq });
    if (selectedCollabGroupId !== groupId || !data?.group) return;
    const wasLoaded = collabLoadedGroupId === groupId;
    selectedCollabGroup = data.group;
    collabLoadedGroupId = groupId;
    const incoming = Array.isArray(data.messages) ? data.messages : [];
    const serverRev = data.group.state_revision;
    if (
      afterSeq > 0 &&
      serverRev !== undefined &&
      collabLastStateRevision >= 0 &&
      serverRev !== collabLastStateRevision
    ) {
      collabLoadingGroupId = null;
      await loadSelectedCollabGroup(true);
      return;
    }
    if (forceReset || afterSeq === 0) {
      selectedCollabMessages = incoming;
    } else if (incoming.length > 0) {
      const bySeq = new Map(selectedCollabMessages.map((m) => [m.seq, m]));
      for (const msg of incoming) bySeq.set(msg.seq, msg);
      selectedCollabMessages = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    }
    collabLastSeq = selectedCollabMessages.at(-1)?.seq ?? data.group.latest_seq ?? collabLastSeq;
    collabLastStateRevision = serverRev ?? collabLastStateRevision;
    const idx = collabGroups.findIndex((g) => g.group_id === groupId);
    if (idx >= 0) collabGroups[idx] = data.group;
    renderCollabGroupList();
    renderCollabDetail();
    if (!wasLoaded) {
      restoreCollabDraft(groupId, data.group);
    }
  } finally {
    if (collabLoadingGroupId === groupId) collabLoadingGroupId = null;
  }
}

function switchTab(next: MainTab): void {
  activeTab = next;
  const isWorkers = next === 'workers';
  const isCollab = next === 'collab';
  const isUsage = next === 'usage';
  const isSettings = next === 'settings';
  el.tabWorkers.setAttribute('aria-selected', String(isWorkers));
  el.tabWorkers.tabIndex = isWorkers ? 0 : -1;
  el.tabCollab.setAttribute('aria-selected', String(isCollab));
  el.tabCollab.tabIndex = isCollab ? 0 : -1;
  el.tabUsage.setAttribute('aria-selected', String(isUsage));
  el.tabUsage.tabIndex = isUsage ? 0 : -1;
  el.tabSettings.setAttribute('aria-selected', String(isSettings));
  el.tabSettings.tabIndex = isSettings ? 0 : -1;
  el.panelWorkers.hidden = !isWorkers;
  el.panelCollab.hidden = !isCollab;
  el.panelUsage.hidden = !isUsage;
  el.panelSettings.hidden = !isSettings;
  el.topbarDivider.hidden = !isWorkers || !selectedDetail;
  el.topbarJobTitle.hidden = !isWorkers || !selectedDetail;
  el.moreActionsMenu.hidden = !isWorkers || !selectedDetail;
  disarmRefreshConfirm();
  disarmAllInlineConfirms();
  const cleanableCount = previewBulkCleanup(jobs, { scope: 'all' }).sessionCount;
  el.clearBtn.hidden = !isWorkers || cleanableCount === 0;
  if (!isWorkers) {
    el.cancelBtn.hidden = true;
  } else if (selectedDetail) {
    renderDetailChrome(selectedDetail);
    renderSteerBar(selectedDetail);
  }

  if (isCollab) {
    void loadCollabGroups(true);
  } else if (isUsage) {
    void loadUsageAnalytics();
  } else if (isSettings) {
    if (currentConfig && !settingsRendered) {
      renderSettings(currentConfig);
    }
    if (!currentConfig || !settingsMetaLoaded) {
      void loadSettings({ force: false });
    }
  }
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
      const parentJob = byId.get(job.steered_from_job_id)!;
      const distinctSessions =
        Boolean(job.session_id) &&
        Boolean(parentJob.session_id) &&
        job.session_id !== parentJob.session_id;
      if (!distinctSessions) {
        union(job.job_id, job.steered_from_job_id);
      }
    }
    if (job.steered_to_job_id && byId.has(job.steered_to_job_id)) {
      const childJob = byId.get(job.steered_to_job_id)!;
      const distinctSessions =
        Boolean(job.session_id) &&
        Boolean(childJob.session_id) &&
        job.session_id !== childJob.session_id;
      if (!distinctSessions) {
        union(job.job_id, job.steered_to_job_id);
      }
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

function workspaceBasename(dir?: string | null): string {
  if (!dir) return '';
  const clean = dir.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx === -1 ? clean : clean.slice(idx + 1);
}

function inferJobRole(job: JobSummary): 'execution' | 'advisor' | 'agent' {
  if (job.role === 'advisor' || job.role === 'execution') return job.role;
  const modelLower = (job.model || '').toLowerCase();
  const harnessId = job.harness_id || job.backend;
  if (currentConfig) {
    const advisorIds = new Set(
      [currentConfig.defaultAdvisorProfile, currentConfig.fallbackAdvisorProfile].filter(Boolean),
    );
    const execIds = new Set(
      [currentConfig.defaultExecutionProfile, currentConfig.fallbackExecutionProfile].filter(Boolean),
    );
    const matched = currentConfig.models.find(
      (m) =>
        m.harness === harnessId &&
        (m.model.toLowerCase() === modelLower ||
          (m.aliases || []).some((a) => a.toLowerCase() === modelLower)),
    );
    if (matched) {
      if (advisorIds.has(matched.id) || matched.role === 'advisor') return 'advisor';
      if (execIds.has(matched.id) || matched.role === 'execution') return 'execution';
    }
  }
  const labelLower = (job.label || '').toLowerCase();
  if (/\b(?:advisor|astra|review|audit)\b/.test(labelLower) || modelLower.includes('astra')) {
    return 'advisor';
  }
  return 'execution';
}

function createConvSvg(kind: 'chat' | 'folder'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.4');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG_NS, 'path');
  if (kind === 'chat') {
    p.setAttribute('d', 'M3 4.2A1.7 1.7 0 0 1 4.7 2.5h6.6A1.7 1.7 0 0 1 13 4.2v4.6a1.7 1.7 0 0 1-1.7 1.7H7.2L4.2 13v-2.5H4.7A1.7 1.7 0 0 1 3 8.8V4.2z');
  } else {
    p.setAttribute('d', 'M2.2 4.5A1.3 1.3 0 0 1 3.5 3.2h2.8l1.3 1.3h4.9A1.3 1.3 0 0 1 13.8 5.8v5.7a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.5z');
  }
  svg.append(p);
  return svg;
}

function makeRolePill(role: 'execution' | 'advisor' | 'agent'): HTMLSpanElement {
  const pill = document.createElement('span');
  pill.className = 'org-role-pill';
  pill.dataset.role = role;
  pill.textContent =
    role === 'advisor'
      ? t('rail.role_advisor')
      : role === 'execution'
        ? t('rail.role_exec')
        : t('rail.role_agent');
  return pill;
}

function chainRepresentative(chain: JobSummary[]): JobSummary {
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const j = chain[i];
    if (j.status === 'running' || j.status === 'queued') return j;
  }
  return chain[chain.length - 1];
}

function findChainForJob(jobId: string | null): JobSummary[] {
  if (!jobId) return [];
  const allChains = groupJobChains(jobs);
  return allChains.find((c) => c.some((j) => j.job_id === jobId)) ?? [];
}

function buildRailItemElement(
  chain: JobSummary[],
  options: { showRole?: boolean } = {},
): HTMLElement {
  const job = chainRepresentative(chain);
  const isRunning = job.status === 'running' || job.status === 'queued';

  const row = document.createElement('div');
  row.className = 'job-card-row';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'job-card';
  if (chain.some((entry) => entry.job_id === selectedJobId)) {
    btn.setAttribute('aria-current', 'true');
  }
  btn.addEventListener('click', () => {
    void selectJob(job.job_id);
  });

  const left = document.createElement('div');
  left.className = 'job-card-left';
  left.append(createRailStatusIcon(job.status));

  const textWrap = document.createElement('div');
  textWrap.className = 'job-card-text';

  const title = document.createElement('span');
  title.className = 'job-card-title';
  const displayName = job.agent_name || chain[0]?.agent_name || job.label || job.job_id;
  title.textContent = displayName;

  const sub = document.createElement('span');
  sub.className = 'job-card-sub org-worker-meta';
  if (options.showRole) {
    sub.append(makeRolePill(inferJobRole(job)));
  }
  const subParts = [job.model];
  if (job.worktree || chain.some((entry) => Boolean(entry.worktree))) subParts.push('wt');
  if (job.fallback_used) subParts.push(t('rail.fallback_tag'));
  else if (job.status === 'running' && (job.idle_seconds ?? 0) >= 60) {
    subParts.push(t('rail.idle_tag', { duration: formatShortDuration(job.idle_seconds ?? 0) }));
  }
  const metaText = document.createElement('span');
  metaText.className = 'job-card-sub';
  metaText.textContent = subParts.join(' · ');
  sub.append(metaText);

  textWrap.append(title, sub);
  left.append(textWrap);

  const displaySeconds = isRunning
    ? job.elapsed_seconds
    : chain.reduce((sum, entry) => sum + (entry.elapsed_seconds || 0), 0);
  const elapsed = document.createElement('span');
  elapsed.className = 'job-card-elapsed mono';
  elapsed.textContent = formatShortDuration(displaySeconds);

  btn.append(left, elapsed);
  row.append(btn);

  if (!isRunning) {
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'rail-delete-btn';
    const hasCliSession = Boolean(job.session_id);
    delBtn.title = hasCliSession
      ? t('rail.delete_session_cli_title')
      : t('rail.delete_session_title');
    delBtn.setAttribute('aria-label', t('rail.delete_aria', { name: displayName }));
    delBtn.append(createTrashIconSvg(13));
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void deleteSessionByJobId(job.job_id, delBtn, {
        deletesCliToo: hasCliSession,
      });
    });
    row.append(delBtn);
  }

  return row;
}

function appendChainsToList(
  target: HTMLUListElement,
  chains: JobSummary[][],
  options: { showRole?: boolean } = {},
): void {
  target.replaceChildren();
  for (const chain of chains) {
    if (chain.length === 0) continue;
    const li = document.createElement('li');
    li.append(buildRailItemElement(chain, { showRole: options.showRole }));
    target.append(li);
  }
}

interface ConversationGroup {
  key: string;
  kind: 'chat' | 'folder';
  conversationId: string | null;
  workdir: string | null;
  title: string;
  subtitle: string;
  jobs: JobSummary[];
  hasActive: boolean;
  latestAt: number;
}

function groupByMainConversation(visible: JobSummary[]): ConversationGroup[] {
  const map = new Map<string, ConversationGroup>();

  for (const job of visible) {
    const convId = job.conversation_id?.trim() || null;
    const wsName = workspaceBasename(job.workdir);
    const key = convId
      ? `conv:${convId}`
      : job.workdir
        ? `ws:${normalizeWorkdirKey(job.workdir)}`
        : 'unlinked';

    let group = map.get(key);
    if (!group) {
      const title = convId
        ? (job.conversation_title?.trim() || t('rail.conversation_fallback', { id: convId.slice(0, 8) }))
        : wsName || t('rail.unlinked_workers');
      const subtitle = convId
        ? [convId.slice(0, 8), wsName].filter(Boolean).join(' · ')
        : t('rail.workspace_unlinked');
      group = {
        key,
        kind: convId ? 'chat' : 'folder',
        conversationId: convId,
        workdir: convId ? null : (job.workdir?.trim() || null),
        title,
        subtitle,
        jobs: [],
        hasActive: false,
        latestAt: 0,
      };
      map.set(key, group);
    }
    if (convId && job.conversation_title?.trim() && group.title.startsWith('Conversation ')) {
      group.title = job.conversation_title.trim();
    }
    group.jobs.push(job);
    if (job.status === 'running' || job.status === 'queued') {
      group.hasActive = true;
    }
    if (job.started_at_ms > group.latestAt) {
      group.latestAt = job.started_at_ms;
    }
  }

  return [...map.values()].sort((a, b) => {
    if (a.hasActive !== b.hasActive) return a.hasActive ? -1 : 1;
    return b.latestAt - a.latestAt;
  });
}

function renderOrgTree(visible: JobSummary[]): void {
  el.orgTreeSection.replaceChildren();
  const groups = groupByMainConversation(visible);
  if (groups.length === 0) return;

  const activeTotal = visible.filter((j) => j.status === 'running' || j.status === 'queued').length;
  const totalChains = groups.reduce((sum, g) => sum + groupJobChains(g.jobs).length, 0);
  const maxSlots = currentConfig?.maxWorkers ?? 10;

  // Compact summary header showing conversations & pool slots
  const root = document.createElement('div');
  root.className = 'org-root';
  const rootLeft = document.createElement('div');
  rootLeft.className = 'org-root-left';
  const rootIcon = document.createElement('span');
  rootIcon.className = 'org-root-icon';
  rootIcon.append(createConvSvg('chat'));
  const rootTitle = document.createElement('span');
  rootTitle.className = 'org-root-title';
  rootTitle.textContent =
    groups.length === 1
      ? t('rail.conversation_singular')
      : t('rail.conversations_count', { count: groups.length });
  rootLeft.append(rootIcon, rootTitle);

  const rootMeta = document.createElement('span');
  rootMeta.className = 'org-root-meta mono';
  rootMeta.textContent =
    activeTotal > 0
      ? t('rail.active_slots', { active: activeTotal, max: maxSlots })
      : totalChains === 1
        ? t('rail.worker_singular')
        : t('rail.workers_count', { count: totalChains });
  root.append(rootLeft, rootMeta);
  el.orgTreeSection.append(root);

  const convList = document.createElement('ul');
  convList.className = 'org-conv-list';
  convList.setAttribute('role', 'list');

  for (const group of groups) {
    const li = document.createElement('li');
    li.className = 'org-agent-node';
    const hasSelected = group.jobs.some((j) => j.job_id === selectedJobId);
    if (hasSelected) li.dataset.selectedBranch = 'true';

    const collapsed = collapsedOrgNodes.has(group.key);

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'org-agent-head';
    head.setAttribute('aria-expanded', String(!collapsed));
    head.title = group.conversationId
      ? `${group.title} (${group.conversationId})`
      : group.title;
    head.addEventListener('click', () => {
      if (collapsedOrgNodes.has(group.key)) collapsedOrgNodes.delete(group.key);
      else collapsedOrgNodes.add(group.key);
      renderJobList();
    });

    const left = document.createElement('div');
    left.className = 'org-agent-left';

    const dot = document.createElement('span');
    dot.className = 'org-dot';
    dot.dataset.active = String(group.hasActive);

    const icon = document.createElement('span');
    icon.className = 'org-conv-icon';
    icon.append(createConvSvg(group.kind));

    const textCol = document.createElement('div');
    textCol.className = 'org-conv-text';
    const nameSpan = document.createElement('span');
    nameSpan.className = 'org-agent-name';
    nameSpan.textContent = group.title;
    const subSpan = document.createElement('span');
    subSpan.className = 'org-conv-sub mono';
    subSpan.textContent = group.subtitle;
    textCol.append(nameSpan, subSpan);

    left.append(dot, icon, textCol);

    const chains = groupJobChains(group.jobs);
    const right = document.createElement('div');
    right.className = 'org-agent-right';
    const countBadge = document.createElement('span');
    countBadge.className = 'rail-count';
    countBadge.textContent = String(chains.length);
    const chevron = document.createElement('span');
    chevron.className = 'org-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.textContent = '›';
    right.append(countBadge, chevron);

    const headRow = document.createElement('div');
    headRow.className = 'org-agent-head-row';
    head.append(left, right);
    headRow.append(head);

    const groupCleanable = previewBulkCleanup(jobs, {
      scope: 'conversation',
      groupKey: group.key,
    }).sessionCount;
    if (groupCleanable > 0) {
      const cleanBtn = document.createElement('button');
      cleanBtn.type = 'button';
      cleanBtn.className = 'org-conv-clean-btn';
      cleanBtn.title = t('rail.clean_conv_title');
      cleanBtn.setAttribute('aria-label', t('rail.clean_conv_aria', { name: group.title }));
      cleanBtn.append(createTrashIconSvg(12));
      cleanBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openBulkCleanupDialog({ scope: 'conversation', groupKey: group.key });
      });
      headRow.append(cleanBtn);
    }
    li.append(headRow);

    const childrenUl = document.createElement('ul');
    childrenUl.className = 'org-sessions';
    childrenUl.setAttribute('role', 'list');
    childrenUl.hidden = collapsed;

    chains.sort((a, b) => {
      const aActive = a.some((j) => j.status === 'running' || j.status === 'queued');
      const bActive = b.some((j) => j.status === 'running' || j.status === 'queued');
      if (aActive !== bActive) return aActive ? -1 : 1;
      const maxA = Math.max(...a.map((j) => j.started_at_ms));
      const maxB = Math.max(...b.map((j) => j.started_at_ms));
      return maxB - maxA;
    });
    appendChainsToList(childrenUl, chains, { showRole: true });
    li.append(childrenUl);
    convList.append(li);
  }

  el.orgTreeSection.append(convList);
}

function renderDetailLineage(job: JobSummary): void {
  el.detailLineage.replaceChildren();

  const convId = job.conversation_id?.trim() || null;
  const wsName = workspaceBasename(job.workdir);
  const convLabel = convId
    ? (job.conversation_title?.trim() || t('rail.conversation_fallback', { id: convId.slice(0, 8) }))
    : wsName || t('rail.main_conversation');

  const convNode = document.createElement('span');
  convNode.className = 'lineage-node';
  convNode.append(createConvSvg(convId ? 'chat' : 'folder'));
  const convText = document.createElement('span');
  convText.textContent = convLabel;
  if (convId) convNode.title = `Conversation ID: ${convId}`;
  convNode.append(convText);

  const sep1 = document.createElement('span');
  sep1.className = 'lineage-sep';
  sep1.textContent = '›';

  const workerNode = document.createElement('span');
  workerNode.className = 'lineage-node';
  workerNode.append(makeRolePill(inferJobRole(job)));
  const modelSpan = document.createElement('span');
  const agentPart = job.agent_name ? `${job.agent_name} · ` : '';
  modelSpan.textContent = `${agentPart}${backendLabel(job.backend)} · ${job.model}`;
  workerNode.append(modelSpan);

  el.detailLineage.append(convNode, sep1, workerNode);

  if (job.sandbox) {
    const sbPill = document.createElement('span');
    sbPill.className = 'sandbox-pill';
    sbPill.dataset.sandbox = job.sandbox;
    sbPill.textContent = formatSandboxLabel(job.sandbox);
    sbPill.title =
      job.sandbox === 'danger-full-access'
        ? t('detail.sandbox_full_title')
        : t('detail.sandbox_title', { sandbox: formatSandboxLabel(job.sandbox) });
    el.detailLineage.append(sbPill);
  }

  if (job.session_id) {
    const sep2 = document.createElement('span');
    sep2.className = 'lineage-sep';
    sep2.textContent = '›';
    const sess = document.createElement('span');
    sess.className = 'mono';
    sess.textContent = t('detail.session_label', { id: job.session_id.slice(0, 8) });
    el.detailLineage.append(sep2, sess);

    if (selectedTranscript?.source === 'cli' && selectedDetail?.job_id === job.job_id) {
      const cliPill = document.createElement('span');
      cliPill.className = 'cli-source-pill mono';
      cliPill.textContent = t('detail.cli_live');
      const liveTitle = t('detail.cli_live_title', { lines: selectedTranscript.raw_line_count });
      cliPill.title = selectedTranscript.path ? `${liveTitle}: ${selectedTranscript.path}` : liveTitle;
      el.detailLineage.append(cliPill);
    }
  }

  if (job.collab_group_id) {
    const collabBtn = document.createElement('button');
    collabBtn.type = 'button';
    collabBtn.className = 'collab-lineage-link mono';
    collabBtn.textContent = job.collab_peer_handle
      ? t('collab.lineage_peer_link', { handle: job.collab_peer_handle })
      : t('collab.lineage_link');
    const targetGroupId = job.collab_group_id;
    collabBtn.addEventListener('click', () => {
      switchTab('collab');
      void selectCollabGroup(targetGroupId);
    });
    el.detailLineage.append(collabBtn);
  }

  el.detailLineage.hidden = false;
}

function renderJobList(): void {
  const cleanableCount = previewBulkCleanup(jobs, { scope: 'all' }).sessionCount;
  el.clearBtn.hidden = activeTab !== 'workers' || cleanableCount === 0;
  if ([...armedInlineConfirms.keys()].some((btn) => el.jobListScroll.contains(btn))) {
    return;
  }

  const visible = jobs.filter(matchesSearch);
  el.emptyList.hidden = visible.length > 0;

  const isTree = railViewMode === 'tree';
  el.railViewTree.setAttribute('aria-pressed', String(isTree));
  el.railViewList.setAttribute('aria-pressed', String(!isTree));

  const railKey = JSON.stringify([
    railViewMode,
    selectedJobId,
    searchQuery,
    currentConfig?.maxWorkers ?? 10,
    [...collapsedOrgNodes].sort(),
    visible.map((j) => [
      j.job_id,
      j.status,
      j.agent_name,
      j.label,
      j.model,
      j.session_id,
      j.conversation_id,
      j.conversation_title,
      j.worktree,
      j.fallback_used,
      formatShortDuration(j.elapsed_seconds),
      j.status === 'running' && (j.idle_seconds ?? 0) >= 60 ? formatShortDuration(j.idle_seconds ?? 0) : '',
    ]),
  ]);
  if (railKey === lastRailRenderKey) {
    return;
  }
  lastRailRenderKey = railKey;

  if (isTree) {
    el.orgTreeSection.hidden = visible.length === 0;
    el.activeSection.hidden = true;
    el.recentSection.hidden = true;
    renderOrgTree(visible);
  } else {
    el.orgTreeSection.hidden = true;
    const chains = groupJobChains(visible);
    const activeChains: JobSummary[][] = [];
    const recentChains: JobSummary[][] = [];
    for (const chain of chains) {
      const hasActive = chain.some((j) => j.status === 'running' || j.status === 'queued');
      if (hasActive) activeChains.push(chain);
      else recentChains.push(chain);
    }

    el.activeSection.hidden = activeChains.length === 0;
    el.activeCountBadge.textContent = String(activeChains.length);
    appendChainsToList(el.activeJobList, activeChains, { showRole: true });

    el.recentSection.hidden = recentChains.length === 0;
    el.recentCountBadge.textContent = String(recentChains.length);
    appendChainsToList(el.recentJobList, recentChains, { showRole: true });
  }

  if (selectedDetail) {
    renderDetailLineage(selectedDetail);
  }
  requestAnimationFrame(() => updateFadeMasks(el.jobListScroll));
}

function renderDetailChrome(job: JobDetail): void {
  el.detailEmpty.hidden = true;
  el.detailBody.hidden = false;
  renderDetailLineage(job);

  const isWorkers = activeTab === 'workers';
  el.topbarDivider.hidden = !isWorkers;
  el.topbarJobTitle.hidden = !isWorkers;
  el.topbarJobTitle.textContent = job.agent_name || job.label || job.job_id;
  el.moreActionsMenu.hidden = !isWorkers;

  const isActive = job.status === 'running' || job.status === 'queued';
  el.cancelBtn.hidden = !isWorkers || !isActive;
  el.cancelBtn.disabled = false;

  // Alerts (only shown on idle >= 60s or fallback)
  const isIdleWarning = job.status === 'running' && (job.idle_seconds ?? 0) >= 60;
  el.detailIdle.hidden = !isIdleWarning;
  if (isIdleWarning) {
    el.detailIdle.textContent = t('detail.idle_badge', { duration: formatShortDuration(job.idle_seconds ?? 0) });
  }

  el.detailFallback.hidden = !job.fallback_used;
  if (job.fallback_used) {
    el.detailFallback.textContent = job.fallback_from
      ? t('detail.fallback_from', { from: job.fallback_from })
      : t('detail.fallback_model');
  }
  const canRewind =
    !isActive &&
    Boolean(job.session_id) &&
    selectedTranscript?.source === 'cli' &&
    Boolean(selectedTranscript.capabilities.rewind);
  const canFork =
    !isActive &&
    Boolean(job.session_id) &&
    selectedTranscript?.source === 'cli' &&
    Boolean(selectedTranscript.capabilities.fork);
  const canDelete = !isActive;
  const deletesCliToo =
    Boolean(job.session_id) &&
    selectedTranscript?.source === 'cli' &&
    selectedTranscript.capabilities.delete !== false;
  const showQuickRewindError = canRewind && Boolean(selectedTranscript?.has_trailing_error);
  const userRewindPts = (selectedTranscript?.rewind_points ?? []).filter((p) => p.kind === 'user');
  const firstUserRewindPt = userRewindPts[0] ?? null;
  const lastUserRewindPt = userRewindPts.at(-1) ?? null;
  const canRewindLastTurn =
    canRewind &&
    (showQuickRewindError || (lastUserRewindPt !== null && lastUserRewindPt.raw_line > 1));
  const canRewindStaticPrompt =
    canRewind && firstUserRewindPt !== null && firstUserRewindPt.raw_line > 1;

  el.detailAlerts.hidden = !isIdleWarning && !job.fallback_used;

  el.rewindPromptBtn.hidden = !canRewindStaticPrompt;
  el.inlineForkBtn.hidden = !canFork;

  el.rewindSessionBtn.hidden = !canRewindLastTurn;
  if (!armedInlineConfirms.has(el.rewindSessionBtn)) {
    el.rewindSessionBtn.textContent = showQuickRewindError
      ? t('menu.undo_before_error')
      : t('menu.undo_last_turn');
  }
  el.forkSessionBtn.hidden = !canFork;
  el.joinCollabBtn.hidden =
    !isCollabEligibleJob(job) || currentConfig?.policy?.collabMode === 'off';
  el.deleteSessionBtn.hidden = !canDelete;
  if (!armedInlineConfirms.has(el.deleteSessionBtn)) {
    el.deleteSessionBtn.textContent = deletesCliToo
      ? t('menu.delete_session_cli')
      : t('menu.delete_session');
  }

  if (job.session_id) {
    el.copySessionBtn.hidden = false;
    el.copySessionBtn.textContent = t('menu.copy_session_short', { id: job.session_id.slice(0, 8) });
    el.copySessionBtn.dataset.sessionId = job.session_id;
  } else {
    el.copySessionBtn.hidden = true;
  }

  el.sendChatBtn.hidden = !canSendChat;
  el.inlineSendBtn.hidden = !canSendChat;

  // User prompt bubble (single-turn only; multi-turn threads render each turn's bubble inline)
  const isMultiTurn = findChainForJob(job.job_id).length > 1;
  const cleanPrompt = stripContextHeader(job.prompt || job.prompt_preview || '');
  currentCleanPrompt = cleanPrompt;
  const ctxFiles = Array.isArray(job.context_files) ? job.context_files : [];
  el.promptBubble.hidden = isMultiTurn || (!cleanPrompt && ctxFiles.length === 0);
  el.promptTime.textContent = formatRelativeTime(job.started_at_ms);

  const promptChromeKey = `${job.job_id}:${cleanPrompt}:${ctxFiles.join('\0')}:${promptExpanded}`;
  if (promptChromeKey !== lastPromptChromeKey) {
    lastPromptChromeKey = promptChromeKey;
    el.detailPromptText.textContent = cleanPrompt;

    const bubbleEl = el.promptBubble.querySelector('.user-bubble') as HTMLElement | null;
    if (promptExpanded) {
      el.detailPromptText.classList.remove('clamped');
      el.detailPromptText.classList.add('expanded');
      if (bubbleEl) {
        bubbleEl.setAttribute('data-expandable', 'true');
        bubbleEl.setAttribute('role', 'button');
        bubbleEl.setAttribute('tabindex', '0');
        bubbleEl.setAttribute('aria-expanded', 'true');
      }
    } else {
      el.detailPromptText.classList.remove('expanded');
      el.detailPromptText.classList.add('clamped');
      requestAnimationFrame(() => {
        if (promptExpanded) return;
        const overflows = el.detailPromptText.scrollHeight > el.detailPromptText.clientHeight + 2;
        if (overflows) {
          el.detailPromptText.classList.add('clamped');
          if (bubbleEl) {
            bubbleEl.setAttribute('data-expandable', 'true');
            bubbleEl.setAttribute('role', 'button');
            bubbleEl.setAttribute('tabindex', '0');
            bubbleEl.setAttribute('aria-expanded', 'false');
          }
        } else {
          el.detailPromptText.classList.remove('clamped');
          if (bubbleEl) {
            bubbleEl.removeAttribute('data-expandable');
            bubbleEl.removeAttribute('role');
            bubbleEl.removeAttribute('tabindex');
            bubbleEl.removeAttribute('aria-expanded');
          }
        }
      });
    }

    el.contextFilesBar.hidden = ctxFiles.length === 0;
    el.contextFilesBar.replaceChildren();
    for (const f of ctxFiles) {
      const pill = document.createElement('span');
      pill.className = 'file-pill';
      pill.textContent = baseName(f);
      pill.title = f;
      el.contextFilesBar.append(pill);
    }
    el.promptBubbleFoot.hidden = ctxFiles.length === 0;
  }

  // Composer footer model & transport indicator
  const transportTag = formatTransportBadge(job.transport);
  const modelPillParts = [
    `${backendLabel(job.backend)} · ${job.model}`,
    job.reasoning_effort ? formatEffortLabel(job.reasoning_effort) : null,
    transportTag,
  ].filter(Boolean);
  el.composerModelPill.textContent = modelPillParts.join(' · ');

  renderSteerBar(job);
}

async function selectJob(jobId: string): Promise<void> {
  const chain = findChainForJob(jobId);
  const targetId = chain.length > 0 ? chainRepresentative(chain).job_id : jobId;
  if (selectedJobId !== targetId) {
    selectedJobId = targetId;
    selectedDetail = null;
    selectedTranscript = null;
    selectedTranscriptVersion = null;
    disarmAllInlineConfirms();
    loadedEvents = [];
    nextSeq = 0;
    earliestLoadedSeq = null;
    totalJobEvents = 0;
    hasMoreEarlierEvents = false;
    loadingEarlierEvents = false;
    renderEarlierEventsPill();
    autoFollow = true;
    promptExpanded = false;
    lastRenderedSignature = '';
    lastPromptChromeKey = '';
    collapsibleState.clear();
    openSteps.clear();
    renderedStepKeys.clear();
    expandedTurnPrompts.clear();
    liveScroll = { key: '', pinned: true, top: 0 };
    el.eventStream.replaceChildren();
    lastTimelineScrollTop = 0;
    el.jumpTopBtn.hidden = true;
    el.jumpBottomBtn.hidden = true;
    el.worktreeBar.hidden = true;
    el.wtDiffDetails.hidden = true;
    el.changesCardFiles.hidden = true;
    el.worktreeBar.dataset.open = 'false';
    el.changesCardHeader.setAttribute('aria-expanded', 'false');
    el.cancelBtn.disabled = true;
    el.composerStopBtn.disabled = true;
    el.wtDiffBtn.disabled = true;
    el.wtApplyBtn.disabled = true;
    el.wtRemoveBtn.disabled = true;
    el.steerLiveBtn.disabled = true;
    el.steerFollowupBtn.disabled = true;
    el.steerInterruptBtn.disabled = true;
    el.steerClearQueueBtn.disabled = true;
    el.steerFeedback.hidden = true;
    el.steerFeedback.textContent = '';
    editingFollowupId = null;
    editingFollowupDraft = '';
    lastQueueRenderKey = '';
    el.steerQueuePanel.hidden = true;
    el.steerQueueList.replaceChildren();
    el.moreActionsMenu.open = false;
    renderJobList();
  }
  await refreshSelectedJob();
}

function renderEarlierEventsPill(): void {
  const show = Boolean(selectedJobId) && hasMoreEarlierEvents;
  el.earlierEventsBar.hidden = !show;
  if (!show) return;
  el.loadEarlierBtn.disabled = loadingEarlierEvents;
  const remaining = Math.max(0, totalJobEvents - loadedEvents.length);
  el.loadEarlierBtn.textContent = loadingEarlierEvents
    ? t('detail.loading_earlier')
    : remaining > 0
      ? t('detail.load_earlier_more', { count: remaining })
      : t('detail.load_earlier');
}

async function loadEarlierEvents(): Promise<void> {
  if (
    !selectedJobId ||
    !selectedDetail ||
    !hasMoreEarlierEvents ||
    loadingEarlierEvents ||
    earliestLoadedSeq === null ||
    earliestLoadedSeq <= 1
  ) {
    return;
  }
  const requestedId = selectedJobId;
  const beforeSeq = earliestLoadedSeq;
  loadingEarlierEvents = true;
  renderEarlierEventsPill();
  try {
    const args: Record<string, unknown> = {
      job_id: requestedId,
      before_seq: beforeSeq,
      limit: 120,
    };
    if (selectedTranscriptVersion) {
      args.known_version = selectedTranscriptVersion;
    }
    const prevTranscriptSource = selectedTranscript?.source ?? null;
    let data = await callAppTool<{
      job?: JobDetail;
      events?: StreamEvent[];
      next_seq?: number;
      total_events?: number;
      earliest_seq?: number | null;
      has_more_before?: boolean;
      transcript?: TranscriptInfo;
      reset_events?: boolean;
    }>('app_get_job', args);
    if (selectedJobId !== requestedId || !data?.job) return;
    const nextTranscriptSource = data.transcript?.source ?? null;
    const sourceTransitioned =
      prevTranscriptSource !== null &&
      nextTranscriptSource !== null &&
      prevTranscriptSource !== nextTranscriptSource;
    if (sourceTransitioned && !data.reset_events) {
      const freshData = await callAppTool<typeof data>('app_get_job', {
        job_id: requestedId,
        since_seq: 0,
        limit: 120,
      });
      if (selectedJobId !== requestedId || !freshData?.job) return;
      data = { ...freshData, reset_events: true };
    }
    selectedDetail = data.job;
    if (data.transcript) {
      selectedTranscript = data.transcript;
      selectedTranscriptVersion = data.transcript.version ?? null;
    }
    if (typeof data.total_events === 'number') {
      totalJobEvents = data.total_events;
    }
    if (data.reset_events || sourceTransitioned) {
      loadedEvents = Array.isArray(data.events) ? [...data.events] : [];
      nextSeq = typeof data.next_seq === 'number' ? data.next_seq : loadedEvents.length;
      earliestLoadedSeq = data.earliest_seq ?? (loadedEvents[0]?.seq ?? null);
      hasMoreEarlierEvents = Boolean(data.has_more_before);
      lastRenderedSignature = '';
      renderDetailChrome(data.job);
      chainTurnCache.set(data.job.job_id, {
        detail: data.job,
        events: [...loadedEvents],
        transcriptSource: data.transcript?.source ?? selectedTranscript?.source,
        hasMoreBefore: hasMoreEarlierEvents,
      });
      renderThread(data.job);
      return;
    }
    const incoming = Array.isArray(data.events) ? data.events : [];
    hasMoreEarlierEvents = Boolean(data.has_more_before) && incoming.length > 0;
    if (incoming.length === 0) return;

    const prevHeight = el.timelinePane.scrollHeight;
    const prevTop = el.timelinePane.scrollTop;
    const existingSeqs = new Set(loadedEvents.map((e) => e.seq));
    const prepended: StreamEvent[] = [];
    for (const ev of incoming) {
      if (!existingSeqs.has(ev.seq)) {
        existingSeqs.add(ev.seq);
        prepended.push(ev);
      }
    }
    if (prepended.length > 0) {
      loadedEvents = [...prepended, ...loadedEvents].sort((a, b) => a.seq - b.seq);
      earliestLoadedSeq = loadedEvents[0]?.seq ?? earliestLoadedSeq;
      autoFollow = false;
      lastRenderedSignature = '';
      chainTurnCache.set(data.job.job_id, {
        detail: data.job,
        events: [...loadedEvents],
        transcriptSource: data.transcript?.source ?? selectedTranscript?.source,
        hasMoreBefore: hasMoreEarlierEvents,
      });
      renderThread(data.job);
      const heightDelta = el.timelinePane.scrollHeight - prevHeight;
      if (heightDelta > 0) {
        el.timelinePane.scrollTop = prevTop + heightDelta;
        lastTimelineScrollTop = el.timelinePane.scrollTop;
      }
    }
  } finally {
    loadingEarlierEvents = false;
    renderEarlierEventsPill();
  }
}

async function refreshSelectedJob(): Promise<void> {
  if (!selectedJobId) return;
  const requestedId = selectedJobId;
  const isInitialFetch = loadedEvents.length === 0 && nextSeq === 0;
  const getJobArgs: Record<string, unknown> = {
    job_id: requestedId,
    since_seq: nextSeq,
  };
  if (isInitialFetch) {
    getJobArgs.limit = 120;
  }
  if (selectedTranscriptVersion) {
    getJobArgs.known_version = selectedTranscriptVersion;
  }
  const prevTranscriptSource = selectedTranscript?.source ?? null;
  let data = await callAppTool<{
    job?: JobDetail;
    events?: StreamEvent[];
    next_seq?: number;
    total_events?: number;
    earliest_seq?: number | null;
    has_more_before?: boolean;
    transcript?: TranscriptInfo;
    reset_events?: boolean;
  }>('app_get_job', getJobArgs);
  if (selectedJobId !== requestedId || !data?.job) return;
  const nextTranscriptSource = data.transcript?.source ?? null;
  const sourceTransitioned =
    prevTranscriptSource !== null &&
    nextTranscriptSource !== null &&
    prevTranscriptSource !== nextTranscriptSource;
  if (sourceTransitioned && !data.reset_events && !isInitialFetch) {
    const freshData = await callAppTool<typeof data>('app_get_job', {
      job_id: requestedId,
      since_seq: 0,
      limit: 120,
    });
    if (selectedJobId !== requestedId || !freshData?.job) return;
    data = { ...freshData, reset_events: true };
  }
  selectedDetail = data.job;
  selectedTranscript = data.transcript ?? null;
  selectedTranscriptVersion = data.transcript?.version ?? null;
  if (typeof data.total_events === 'number') {
    totalJobEvents = data.total_events;
  }
  renderDetailChrome(data.job);
  if (data.reset_events || isInitialFetch || sourceTransitioned) {
    loadedEvents = Array.isArray(data.events) ? [...data.events] : [];
    nextSeq = typeof data.next_seq === 'number' ? data.next_seq : loadedEvents.length;
    earliestLoadedSeq = data.earliest_seq ?? (loadedEvents[0]?.seq ?? null);
    hasMoreEarlierEvents = Boolean(data.has_more_before);
    if (data.reset_events || sourceTransitioned) lastRenderedSignature = '';
  } else {
    if (Array.isArray(data.events) && data.events.length > 0) {
      const existingSeqs = new Set(loadedEvents.map((e) => e.seq));
      for (const ev of data.events) {
        if (!existingSeqs.has(ev.seq)) {
          existingSeqs.add(ev.seq);
          loadedEvents.push(ev);
        }
      }
      if (earliestLoadedSeq === null && loadedEvents.length > 0) {
        earliestLoadedSeq = loadedEvents[0].seq;
      }
    }
    if (typeof data.next_seq === 'number') {
      nextSeq = Math.max(nextSeq, data.next_seq);
    }
  }
  renderEarlierEventsPill();
  chainTurnCache.set(data.job.job_id, {
    detail: data.job,
    events: [...loadedEvents],
    transcriptSource: data.transcript?.source ?? selectedTranscript?.source,
    hasMoreBefore: hasMoreEarlierEvents,
  });

  // Only load prior chain turns that do NOT share the same CLI-backed session_id
  // (a live CLI transcript already contains all turns for that session_id).
  const chain = findChainForJob(requestedId);
  const isCliBacked = data.transcript?.source === 'cli' && Boolean(data.job.session_id);
  if (chain.length > 1) {
    for (const entry of chain) {
      if (entry.job_id === requestedId) continue;
      if (isCliBacked && entry.session_id && entry.session_id === data.job.session_id) {
        continue;
      }
      const cached = chainTurnCache.get(entry.job_id);
      const cachedTerminal =
        cached && cached.detail.status !== 'running' && cached.detail.status !== 'queued';
      if (cachedTerminal) continue;
      const priorData = await callAppTool<{
        job?: JobDetail;
        events?: StreamEvent[];
        transcript?: TranscriptInfo;
        has_more_before?: boolean;
      }>('app_get_job', {
        job_id: entry.job_id,
        since_seq: 0,
      });
      if (selectedJobId !== requestedId) return;
      if (priorData?.job) {
        chainTurnCache.set(entry.job_id, {
          detail: priorData.job,
          events: Array.isArray(priorData.events) ? priorData.events : [],
          transcriptSource: priorData.transcript?.source,
          hasMoreBefore: Boolean(priorData.has_more_before),
        });
      }
    }
  }
  renderThread(data.job);
}

function applyJobList(nextJobs: JobSummary[]): void {
  jobs = nextJobs;
  if (!selectedJobId && jobs.length > 0) {
    const firstActive = jobs.find((j) => j.status === 'running' || j.status === 'queued');
    const initialId = (firstActive || jobs[0]).job_id;
    const chain = findChainForJob(initialId);
    selectedJobId = chain.length > 0 ? chainRepresentative(chain).job_id : initialId;
  } else if (selectedJobId) {
    if (!jobs.some((j) => j.job_id === selectedJobId)) {
      selectedJobId = jobs.length > 0 ? jobs[0].job_id : null;
      loadedEvents = [];
      nextSeq = 0;
      lastRenderedSignature = '';
      el.eventStream.replaceChildren();
      if (!selectedJobId) {
        selectedDetail = null;
        el.detailEmpty.hidden = false;
        el.detailBody.hidden = true;
        el.topbarDivider.hidden = true;
        el.topbarJobTitle.hidden = true;
        el.moreActionsMenu.hidden = true;
        el.cancelBtn.hidden = true;
        el.topbarRewindBtn.hidden = true;
        el.topbarForkBtn.hidden = true;
        el.topbarDeleteBtn.hidden = true;
      }
    } else {
      // If a newer turn (steer/resume) joined the currently viewed session chain, follow it seamlessly.
      const chain = findChainForJob(selectedJobId);
      if (chain.length > 1) {
        const rep = chainRepresentative(chain);
        if (rep.job_id !== selectedJobId) {
          if (selectedDetail) {
            chainTurnCache.set(selectedDetail.job_id, {
              detail: selectedDetail,
              events: [...loadedEvents],
              transcriptSource: selectedTranscript?.source,
            });
          }
          selectedJobId = rep.job_id;
          loadedEvents = [];
          nextSeq = 0;
          lastRenderedSignature = '';
          lastPromptChromeKey = '';
        }
      }
    }
  }
  renderJobList();
}

function applyRequestedFocus(focusJobId?: string | null, focusSeq?: number): boolean {
  if (!focusJobId || typeof focusSeq !== 'number' || focusSeq <= lastHandledFocusSeq) {
    return false;
  }
  if (!jobs.some((j) => j.job_id === focusJobId)) {
    return false;
  }
  lastHandledFocusSeq = focusSeq;
  if (activeTab !== 'workers') {
    switchMainTab('workers');
  }
  const chain = findChainForJob(focusJobId);
  const targetId = chain.length > 0 ? chainRepresentative(chain).job_id : focusJobId;
  if (selectedJobId !== targetId) {
    void selectJob(targetId);
    return true;
  }
  return false;
}

async function refreshAll(): Promise<void> {
  if (pollingInFlight) return;
  pollingInFlight = true;
  try {
    const data = await callAppTool<{
      jobs?: JobSummary[];
      focus_job_id?: string | null;
      focus_seq?: number;
    }>('app_list_jobs', {});
    let switchedViaFocus = false;
    if (data?.jobs) {
      applyJobList(data.jobs);
      switchedViaFocus = applyRequestedFocus(data.focus_job_id, data.focus_seq);
    }
    if (!switchedViaFocus && selectedJobId && activeTab === 'workers') {
      await refreshSelectedJob();
    } else if (activeTab === 'collab') {
      await loadCollabGroups(true);
    } else if (activeTab === 'usage') {
      void loadUsageAnalytics();
    }
    if (activeTab !== 'collab') {
      collabBgPollTick += 1;
      if (collabUnsettledCount > 0 || collabBgPollTick % 3 === 1) {
        void loadCollabGroups(false);
      }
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
  const hasActive = jobs.some((j) => j.status === 'running' || j.status === 'queued') || collabUnsettledCount > 0;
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
  const args: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < val.length; i += 1) {
    const ch = val[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < val.length && (val[i + 1] === '"' || val[i + 1] === '\\')) {
        cur += val[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) args.push(cur);
  return args;
}

function formatArgsText(args?: string[]): string {
  if (!Array.isArray(args) || args.length === 0) return '';
  return args
    .map((arg) => {
      if (arg === '') return '""';
      if (/[\s"']/.test(arg)) {
        return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      }
      return arg;
    })
    .join(' ');
}

const STOCK_NATIVE_HARNESS_IDS = new Set<string>([
  'pi',
  'codex',
  'claude',
  'gemini',
  'opencode',
  'dsh',
  'copilot',
  'cursor',
  'qwen',
  'kimi',
  'droid',
  'amp',
  'goose',
]);

const STOCK_MODEL_KEYS = new Set<string>([
  'pi-default\0pi\0default',
  'codex-default\0codex\0gpt-5.4',
  'claude-sonnet\0claude\0sonnet',
  'claude-opus\0claude\0opus',
  'gemini-pro\0gemini\0gemini-2.5-pro',
  'opencode-default\0opencode\0default',
  'dsh-default\0dsh\0deepseek-official/deepseek-chat',
  'copilot-default\0copilot\0default',
  'cursor-auto\0cursor\0auto',
  'qwen-coder\0qwen\0default',
  'kimi-default\0kimi\0default',
  'droid-default\0droid\0default',
  'amp-smart\0amp\0smart',
  'goose-default\0goose\0default',
]);

function isHarnessManual(h: HarnessConfig): boolean {
  return (
    h.userAdded === true ||
    h.type === 'acp' ||
    h.type === 'custom' ||
    !STOCK_NATIVE_HARNESS_IDS.has(h.id) ||
    Boolean(
      h.command?.trim() ||
        (h.extraArgs && h.extraArgs.length > 0) ||
        (h.env && Object.keys(h.env).length > 0),
    )
  );
}

function isHarnessVisible(h: HarnessConfig): boolean {
  if (isHarnessManual(h)) return true;
  const probe = probesById.get(h.id);
  if (probe) return probe.installed;
  return probesLoaded ? false : h.enabled;
}

function isModelManual(m: ModelProfile): boolean {
  if (m.userAdded === true) return true;
  return !STOCK_MODEL_KEYS.has(`${m.id}\0${m.harness}\0${m.model}`);
}

function isModelReferencedAsDefault(cfg: UserConfig, modelId: string): boolean {
  return (
    cfg.defaultExecutionProfile === modelId ||
    cfg.defaultAdvisorProfile === modelId ||
    cfg.fallbackExecutionProfile === modelId ||
    cfg.fallbackAdvisorProfile === modelId
  );
}

function isModelDetectedLocally(m: ModelProfile): boolean {
  if (!discoveryLoaded) return true;
  const harnessModels = discoveredModels.filter((d) => d.harness === m.harness);
  if (harnessModels.length === 0) {
    return probesById.get(m.harness)?.installed === true;
  }
  const canonical = m.model.toLowerCase();
  return harnessModels.some((d) => d.model.toLowerCase() === canonical);
}

function isModelMissingFromLocalCatalog(m: ModelProfile): boolean {
  if (!discoveryLoaded) return false;
  const summary = discoveredHarnesses.find((h) => h.harness === m.harness);
  if (summary && summary.authoritativeCatalog === false) return false;
  const harnessModels = discoveredModels.filter((d) => d.harness === m.harness);
  if (harnessModels.length === 0) {
    return Boolean(summary && summary.authoritativeCatalog === true);
  }
  const canonical = m.model.toLowerCase();
  return !harnessModels.some((d) => d.model.toLowerCase() === canonical);
}

function isModelVisible(cfg: UserConfig, m: ModelProfile): boolean {
  const harness = cfg.harnesses[m.harness];
  // Models whose harness is missing or hidden (e.g. an undetected built-in CLI
  // that was added then hidden again) stay hidden even if flagged userAdded.
  if (!harness || !isHarnessVisible(harness)) {
    return isModelReferencedAsDefault(cfg, m.id);
  }
  if (isModelManual(m)) return true;
  if (!harness || !isHarnessVisible(harness) || !harness.enabled) {
    return isModelReferencedAsDefault(cfg, m.id);
  }
  if (isModelReferencedAsDefault(cfg, m.id)) return true;
  if (isHarnessManual(harness)) return true;
  return isModelDetectedLocally(m);
}

function repairModelReferences(
  cfg: UserConfig,
  removedIds: ReadonlySet<string>,
  renamed?: { from: string; to: string },
): void {
  if (renamed && renamed.from && renamed.to && renamed.from !== renamed.to) {
    if (cfg.defaultExecutionProfile === renamed.from) {
      cfg.defaultExecutionProfile = renamed.to;
    }
    if (cfg.defaultAdvisorProfile === renamed.from) {
      cfg.defaultAdvisorProfile = renamed.to;
    }
    if (cfg.fallbackExecutionProfile === renamed.from) {
      cfg.fallbackExecutionProfile = renamed.to;
    }
    if (cfg.fallbackAdvisorProfile === renamed.from) {
      cfg.fallbackAdvisorProfile = renamed.to;
    }
  }
  if (removedIds.size > 0) {
    const fallbackModelId =
      cfg.models.find((entry) => cfg.harnesses[entry.harness]?.enabled)?.id ||
      cfg.models[0]?.id ||
      '';
    if (removedIds.has(cfg.defaultExecutionProfile) && fallbackModelId) {
      cfg.defaultExecutionProfile = fallbackModelId;
    }
    if (removedIds.has(cfg.defaultAdvisorProfile) && fallbackModelId) {
      cfg.defaultAdvisorProfile = fallbackModelId;
    }
    if (cfg.fallbackExecutionProfile && removedIds.has(cfg.fallbackExecutionProfile)) {
      cfg.fallbackExecutionProfile = undefined;
    }
    if (cfg.fallbackAdvisorProfile && removedIds.has(cfg.fallbackAdvisorProfile)) {
      cfg.fallbackAdvisorProfile = undefined;
    }
  }
}

const ALL_REASONING_EFFORTS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
] as const;

const EFFORT_UNSUPPORTED_HARNESS_TYPES = new Set<HarnessType>([
  'opencode',
  'copilot',
  'amp',
]);

const clearedEffortPickingModels = new Set<string>();

type EffortEditorScope = 'base' | EffortRole;

function effortPickingKey(modelId: string, scope: EffortEditorScope): string {
  return `${modelId}\0${scope}`;
}

function clearModelPickingKeys(modelId: string): void {
  const prefix = `${modelId}\0`;
  for (const key of [...clearedEffortPickingModels]) {
    if (key.startsWith(prefix)) clearedEffortPickingModels.delete(key);
  }
}

function renameModelPickingKeys(prevId: string, nextId: string): void {
  if (!prevId || !nextId || prevId === nextId) return;
  const prefix = `${prevId}\0`;
  for (const key of [...clearedEffortPickingModels]) {
    if (key.startsWith(prefix)) {
      clearedEffortPickingModels.delete(key);
      clearedEffortPickingModels.add(`${nextId}\0${key.slice(prefix.length)}`);
    }
  }
}

function normalizeModelRole(role: ModelRole | string): ModelRole {
  return role === 'review' ? 'advisor' : (role as ModelRole);
}

function formatModelRoleLabel(role: ModelRole | string, short = false): string {
  const norm = normalizeModelRole(role);
  if (norm === 'execution') return t('settings.role_execution');
  if (norm === 'advisor') return t('settings.role_advisor');
  return t(short ? 'settings.role_both_short' : 'settings.role_both');
}

const EFFORT_LABEL_KEYS: Record<string, I18nKey> = {
  low: 'settings.effort_low',
  medium: 'settings.effort_medium',
  high: 'settings.effort_high',
  xhigh: 'settings.effort_xhigh',
  max: 'settings.effort_max',
  ultra: 'settings.effort_ultra',
  persistent: 'settings.effort_persistent',
};

function formatEffortLabel(effort: string): string {
  const key = EFFORT_LABEL_KEYS[effort.toLowerCase()];
  return key ? t(key) : effort;
}

function formatSandboxLabel(sandbox: string): string {
  if (sandbox === 'danger-full-access') return t('detail.full_access');
  if (sandbox === 'workspace-write') return t('detail.sandbox_workspace_write');
  if (sandbox === 'read-only') return t('detail.sandbox_read_only');
  return sandbox;
}

function hasRoleEfforts(m: ModelProfile): boolean {
  return Boolean(
    m.roleEfforts &&
      (m.roleEfforts.execution !== undefined || m.roleEfforts.advisor !== undefined),
  );
}

function getSingleRoleEffortSource(m: ModelProfile): {
  source: RoleEffortConfig;
  effectiveRole?: EffortRole;
} {
  const role = normalizeModelRole(m.role);
  if (role !== 'both' && m.roleEfforts?.[role] !== undefined) {
    return { source: m.roleEfforts[role]!, effectiveRole: role };
  }
  return { source: m, effectiveRole: undefined };
}

function cloneEffortFields(src: RoleEffortConfig): RoleEffortConfig {
  const copy: RoleEffortConfig = {};
  if (src.allowedEfforts && src.allowedEfforts.length > 0) {
    copy.allowedEfforts = [...new Set(src.allowedEfforts)];
  }
  if (src.defaultEffort) copy.defaultEffort = src.defaultEffort;
  if (src.userGatedEfforts && src.userGatedEfforts.length > 0) {
    copy.userGatedEfforts = [...new Set(src.userGatedEfforts)];
  }
  return copy;
}

function getEffectiveModelEfforts(m: ModelProfile, role?: EffortRole): string[] {
  const override = role ? m.roleEfforts?.[role] : undefined;
  if (override) {
    if (override.allowedEfforts && override.allowedEfforts.length > 0) {
      return [...new Set(override.allowedEfforts)];
    }
    if (m.supportedEfforts && m.supportedEfforts.length > 0) {
      return [...new Set(m.supportedEfforts)];
    }
    return [];
  }
  if (m.allowedEfforts && m.allowedEfforts.length > 0) return [...new Set(m.allowedEfforts)];
  if (m.supportedEfforts && m.supportedEfforts.length > 0) return [...new Set(m.supportedEfforts)];
  return [];
}

function getModelDefaultEffort(m: ModelProfile, role?: EffortRole): string | undefined {
  const override = role ? m.roleEfforts?.[role] : undefined;
  if (override) {
    if (override.allowedEfforts && override.allowedEfforts.length === 1) {
      return override.allowedEfforts[0];
    }
    return override.defaultEffort || undefined;
  }
  if (m.allowedEfforts && m.allowedEfforts.length === 1) return m.allowedEfforts[0];
  return m.defaultEffort || undefined;
}

function formatSingleEffortBadge(eff: string[], def: string): string {
  if (eff.length === 0) return def ? `${formatEffortLabel(def)}*` : '';
  if (eff.length === 1) return formatEffortLabel(eff[0]);
  if (eff.length <= 3) {
    return eff
      .map((e) => {
        const lbl = formatEffortLabel(e);
        return e === def ? `${lbl}*` : lbl;
      })
      .join(' · ');
  }
  const leadEff = def && eff.includes(def) ? def : eff[0];
  const lead = def && eff.includes(def) ? `${formatEffortLabel(leadEff)}*` : formatEffortLabel(leadEff);
  return `${lead} · +${eff.length - 1}`;
}

function formatEffortSummaryBadge(m: ModelProfile, role?: EffortRole): string {
  if (role) {
    const eff = getEffectiveModelEfforts(m, role);
    const def = getModelDefaultEffort(m, role) || '';
    return formatSingleEffortBadge(eff, def);
  }
  const modelRole = normalizeModelRole(m.role);
  if (modelRole === 'both' && hasRoleEfforts(m)) {
    const execPart = formatEffortSummaryBadge(m, 'execution');
    const advPart = formatEffortSummaryBadge(m, 'advisor');
    const parts: string[] = [];
    if (execPart) parts.push(`${t('settings.effort_role_exec_short')}: ${execPart}`);
    if (advPart) parts.push(`${t('settings.effort_role_advisor_short')}: ${advPart}`);
    return parts.join(' | ');
  }
  if (modelRole !== 'both') {
    return formatEffortSummaryBadge(m, modelRole);
  }
  const eff = getEffectiveModelEfforts(m);
  const def = getModelDefaultEffort(m) || '';
  return formatSingleEffortBadge(eff, def);
}

function renderProfileSelects(cfg: UserConfig): void {
  const selectableModels = cfg.models.filter((m) => {
    const harness = cfg.harnesses[m.harness];
    return (
      Boolean(harness?.enabled) &&
      isModelVisible(cfg, m) &&
      !isModelMissingFromLocalCatalog(m)
    );
  });
  const fill = (
    select: HTMLSelectElement,
    current: string,
    role: EffortRole,
    allowEmpty = false,
  ) => {
    select.replaceChildren();
    if (allowEmpty) {
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = t('settings.none');
      select.append(noneOpt);
    }
    const list = [...selectableModels];
    if (current && !list.some((m) => m.id === current)) {
      const fallback = cfg.models.find((m) => m.id === current);
      if (fallback) list.push(fallback);
    }
    for (const m of list) {
      const opt = document.createElement('option');
      opt.value = m.id;
      const baseLabel = m.label || `${m.harness} · ${m.model}`;
      const effortTag = formatEffortSummaryBadge(m, role);
      const withEffort = effortTag ? `${baseLabel} [${effortTag}]` : baseLabel;
      const tags: string[] = [];
      if (!cfg.harnesses[m.harness]?.enabled) tags.push(t('settings.tag_disabled'));
      if (isModelMissingFromLocalCatalog(m)) tags.push(t('settings.not_in_catalog'));
      opt.textContent = tags.length > 0 ? `${withEffort} (${tags.join(', ')})` : withEffort;
      select.append(opt);
    }
    select.value = current || '';
  };
  fill(el.cfgDefaultExec, cfg.defaultExecutionProfile, 'execution');
  fill(el.cfgDefaultAdvisor, cfg.defaultAdvisorProfile, 'advisor');
  fill(el.cfgFallbackExec, cfg.fallbackExecutionProfile || '', 'execution', true);
  fill(el.cfgFallbackAdvisor, cfg.fallbackAdvisorProfile || '', 'advisor', true);
}

interface HarnessPreset {
  key: string;
  tier: 'native' | 'acp' | 'custom';
  label: string;
  labelKey?: I18nKey;
  idBase: string;
  harness: Omit<HarnessConfig, 'id'>;
  model?: Omit<ModelProfile, 'harness'>;
}

function presetDisplayLabel(preset: HarnessPreset): string {
  return preset.labelKey ? t(preset.labelKey) : preset.label;
}

const NATIVE_HARNESS_PRESETS: readonly HarnessPreset[] = [
  {
    key: 'native:pi',
    tier: 'native',
    label: 'Pi CLI',
    idBase: 'pi',
    harness: { type: 'pi', displayName: 'Pi CLI', enabled: true },
    model: { id: 'pi-default', label: 'Pi · Default', model: 'default', aliases: ['pi-default'], role: 'execution', supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  },
  {
    key: 'native:codex',
    tier: 'native',
    label: 'Codex CLI',
    idBase: 'codex',
    harness: { type: 'codex', displayName: 'Codex CLI', enabled: true },
    model: { id: 'codex-default', label: 'Codex · GPT-5.4', model: 'gpt-5.4', aliases: ['codex-default'], role: 'both', supportedEfforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
  },
  {
    key: 'native:claude',
    tier: 'native',
    label: 'Claude Code',
    idBase: 'claude',
    harness: { type: 'claude', displayName: 'Claude Code', enabled: true },
    model: { id: 'claude-sonnet', label: 'Claude · Sonnet', model: 'sonnet', aliases: ['claude-sonnet', 'sonnet'], role: 'both', supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
  },
  {
    key: 'native:gemini',
    tier: 'native',
    label: 'Gemini CLI',
    idBase: 'gemini',
    harness: { type: 'gemini', displayName: 'Gemini CLI', enabled: true },
    model: { id: 'gemini-pro', label: 'Gemini · Pro', model: 'gemini-2.5-pro', aliases: ['gemini-pro', 'gemini-2.5-pro'], role: 'both', supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
  },
  {
    key: 'native:opencode',
    tier: 'native',
    label: 'OpenCode',
    idBase: 'opencode',
    harness: { type: 'opencode', displayName: 'OpenCode', enabled: true },
    model: { id: 'opencode-default', label: 'OpenCode · Default', model: 'default', aliases: ['opencode-default'], role: 'both' },
  },
  {
    key: 'native:dsh',
    tier: 'native',
    label: 'DeepSeek Harness',
    idBase: 'dsh',
    harness: { type: 'dsh', displayName: 'DeepSeek Harness', enabled: true },
    model: { id: 'dsh-default', label: 'DSH · DeepSeek Chat', model: 'deepseek-official/deepseek-chat', aliases: ['dsh-default'], role: 'both', supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  },
  {
    key: 'native:copilot',
    tier: 'native',
    label: 'GitHub Copilot CLI',
    idBase: 'copilot',
    harness: { type: 'copilot', displayName: 'GitHub Copilot CLI', enabled: true },
    model: { id: 'copilot-default', label: 'Copilot · Default', model: 'default', aliases: ['copilot-default'], role: 'both' },
  },
  {
    key: 'native:cursor',
    tier: 'native',
    label: 'Cursor CLI',
    idBase: 'cursor',
    harness: { type: 'cursor', displayName: 'Cursor CLI', enabled: true },
    model: { id: 'cursor-auto', label: 'Cursor · Auto', model: 'auto', aliases: ['cursor-auto'], role: 'both' },
  },
  {
    key: 'native:qwen',
    tier: 'native',
    label: 'Qwen Code',
    idBase: 'qwen',
    harness: { type: 'qwen', displayName: 'Qwen Code', enabled: true },
    model: { id: 'qwen-coder', label: 'Qwen · Coder', model: 'default', aliases: ['qwen-coder'], role: 'both' },
  },
  {
    key: 'native:kimi',
    tier: 'native',
    label: 'Kimi CLI',
    idBase: 'kimi',
    harness: { type: 'kimi', displayName: 'Kimi CLI', enabled: true },
    model: { id: 'kimi-default', label: 'Kimi · Default', model: 'default', aliases: ['kimi-default'], role: 'both' },
  },
  {
    key: 'native:droid',
    tier: 'native',
    label: 'Factory Droid',
    idBase: 'droid',
    harness: { type: 'droid', displayName: 'Factory Droid', enabled: true },
    model: { id: 'droid-default', label: 'Droid · Default', model: 'default', aliases: ['droid-default'], role: 'both', supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  },
  {
    key: 'native:amp',
    tier: 'native',
    label: 'Amp CLI',
    idBase: 'amp',
    harness: { type: 'amp', displayName: 'Amp CLI', enabled: true },
    model: { id: 'amp-smart', label: 'Amp · Smart', model: 'smart', aliases: ['amp-smart'], role: 'both' },
  },
  {
    key: 'native:goose',
    tier: 'native',
    label: 'Goose CLI',
    idBase: 'goose',
    harness: { type: 'goose', displayName: 'Goose CLI', enabled: true },
    model: { id: 'goose-default', label: 'Goose · Default', model: 'default', aliases: ['goose-default'], role: 'both' },
  },
];

const FALLBACK_HARNESS_PRESETS: readonly HarnessPreset[] = [
  {
    key: 'acp:custom',
    tier: 'acp',
    label: 'ACP Agent (Custom)',
    labelKey: 'settings.preset_acp_custom',
    idBase: 'acp',
    harness: { type: 'acp', displayName: 'ACP Agent', enabled: true, command: '', extraArgs: [] },
    model: { id: 'acp-default', label: 'ACP · Default', model: 'default', role: 'both' },
  },
  {
    key: 'acp:gemini',
    tier: 'acp',
    label: 'Gemini CLI (ACP)',
    idBase: 'gemini-acp',
    harness: { type: 'acp', displayName: 'Gemini CLI (ACP)', enabled: true, command: 'gemini', extraArgs: ['--acp'] },
    model: { id: 'gemini-acp-default', label: 'Gemini ACP · Default', model: 'default', role: 'both' },
  },
  {
    key: 'acp:opencode',
    tier: 'acp',
    label: 'OpenCode (ACP)',
    idBase: 'opencode-acp',
    harness: { type: 'acp', displayName: 'OpenCode (ACP)', enabled: true, command: 'opencode', extraArgs: ['acp'] },
    model: { id: 'opencode-acp-default', label: 'OpenCode ACP · Default', model: 'default', role: 'both' },
  },
  {
    key: 'acp:goose',
    tier: 'acp',
    label: 'Goose (ACP)',
    idBase: 'goose-acp',
    harness: { type: 'acp', displayName: 'Goose (ACP)', enabled: true, command: 'goose', extraArgs: ['acp'] },
    model: { id: 'goose-acp-default', label: 'Goose ACP · Default', model: 'default', role: 'both' },
  },
  {
    key: 'acp:kimi',
    tier: 'acp',
    label: 'Kimi CLI (ACP)',
    idBase: 'kimi-acp',
    harness: { type: 'acp', displayName: 'Kimi CLI (ACP)', enabled: true, command: 'kimi', extraArgs: ['acp'] },
    model: { id: 'kimi-acp-default', label: 'Kimi ACP · Default', model: 'default', role: 'both' },
  },
  {
    key: 'custom:aider',
    tier: 'custom',
    label: 'Aider',
    idBase: 'aider',
    harness: { type: 'custom', displayName: 'Aider', enabled: true, command: 'aider', argsTemplate: ['--model', '{{model}}', '--message', '{{prompt}}', '--yes-always', '--no-auto-commits'], promptMode: 'arg', outputMode: 'text' },
    model: { id: 'aider-default', label: 'Aider · Default', model: 'default', role: 'both' },
  },
  {
    key: 'custom:continue',
    tier: 'custom',
    label: 'Continue CLI (cn)',
    idBase: 'continue',
    harness: { type: 'custom', displayName: 'Continue CLI', enabled: true, command: 'cn', argsTemplate: ['-p', '--format', 'json', '--silent', '--model', '{{model}}'], resumeArgsTemplate: ['-p', '--resume', '--format', 'json', '--silent'], promptMode: 'stdin', outputMode: 'jsonl' },
    model: { id: 'continue-default', label: 'Continue · Default', model: 'default', role: 'both' },
  },
  {
    key: 'custom:kiro',
    tier: 'custom',
    label: 'Kiro CLI',
    idBase: 'kiro',
    harness: { type: 'custom', displayName: 'Kiro CLI', enabled: true, command: 'kiro-cli', argsTemplate: ['chat', '--no-interactive', '--trust-all-tools'], promptMode: 'stdin', outputMode: 'text' },
    model: { id: 'kiro-default', label: 'Kiro · Default', model: 'default', role: 'both' },
  },
  {
    key: 'custom:vibe',
    tier: 'custom',
    label: 'Mistral Vibe',
    idBase: 'vibe',
    harness: { type: 'custom', displayName: 'Mistral Vibe', enabled: true, command: 'vibe', argsTemplate: ['-p', '{{prompt}}', '--output', 'streaming', '--auto-approve'], promptMode: 'arg', outputMode: 'jsonl' },
    model: { id: 'vibe-default', label: 'Vibe · Default', model: 'default', role: 'both' },
  },
  {
    key: 'custom:blank',
    tier: 'custom',
    label: 'Custom CLI (Blank)',
    labelKey: 'settings.preset_custom_blank',
    idBase: 'custom',
    harness: { type: 'custom', displayName: 'Custom CLI', enabled: true, command: 'my-cli', argsTemplate: ['--model', '{{model}}'], promptMode: 'stdin', outputMode: 'jsonl' },
  },
];

function addableNativePresets(cfg: UserConfig): HarnessPreset[] {
  return NATIVE_HARNESS_PRESETS.filter((p) => {
    const existing = cfg.harnesses[p.idBase];
    return !existing || !isHarnessVisible(existing);
  });
}

function allHarnessPresets(cfg: UserConfig): HarnessPreset[] {
  return [...addableNativePresets(cfg), ...FALLBACK_HARNESS_PRESETS];
}

function renderHarnessPresetSelect(cfg: UserConfig): void {
  const sel = el.harnessPresetSelect;
  if (!sel) return;
  const prev = sel.value;
  sel.replaceChildren();

  const missingNative = addableNativePresets(cfg);
  const acpPresets = FALLBACK_HARNESS_PRESETS.filter((p) => p.tier === 'acp');
  const customPresets = FALLBACK_HARNESS_PRESETS.filter((p) => p.tier === 'custom');

  const addGroup = (title: string, items: readonly HarnessPreset[]) => {
    if (items.length === 0) return;
    const og = document.createElement('optgroup');
    og.label = title;
    for (const item of items) {
      const opt = document.createElement('option');
      opt.value = item.key;
      opt.textContent = presetDisplayLabel(item);
      og.append(opt);
    }
    sel.append(og);
  };

  addGroup(t('settings.tier_native'), missingNative);
  addGroup(t('settings.tier_acp'), acpPresets);
  addGroup(t('settings.tier_custom'), customPresets);

  if (prev && [...sel.options].some((o) => o.value === prev)) {
    sel.value = prev;
  }
}

function uniqueHarnessId(cfg: UserConfig, base: string): string {
  if (!(base in cfg.harnesses)) return base;
  let i = 2;
  while (`${base}-${i}` in cfg.harnesses) i += 1;
  return `${base}-${i}`;
}

function harnessTierLabel(type: HarnessType): string {
  if (type === 'acp') return t('settings.harness_tier_acp');
  if (type === 'custom') return t('settings.harness_tier_custom');
  return t('settings.harness_tier_native');
}

function renderHarnessesEditor(cfg: UserConfig): void {
  el.harnessesEditor.replaceChildren();
  const allEntries = Object.values(cfg.harnesses);
  const entries = allEntries.filter((h) => isHarnessVisible(h));
  const hiddenCount = allEntries.length - entries.length;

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
    const tier = harnessTierLabel(h.type);
    subSpan.textContent =
      h.type === 'custom' || h.type === 'acp'
        ? `${h.id} · ${tier}`
        : h.id === h.type
          ? `${h.id} · ${tier}`
          : `${h.id} · ${h.type} · ${tier}`;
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
        ? (probe.version ? probe.version.slice(0, 18) : t('settings.probe_installed'))
        : t('settings.probe_not_found');
      right.append(badge);
    }

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'toggle-switch';
    cb.checked = h.enabled;
    cb.setAttribute('aria-label', t('settings.enable_harness_aria', { name: h.displayName }));
    cb.addEventListener('click', (e) => {
      e.stopPropagation();
    });
    cb.addEventListener('change', () => {
      h.enabled = cb.checked;
      renderProfileSelects(cfg);
      renderModelsEditor(cfg);
      if (!el.discoverPanel.hidden) renderDiscoverPanel();
      syncRawJson();
    });

    const chevron = document.createElement('span');
    chevron.className = 'accordion-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.textContent = '›';

    right.append(cb, chevron);
    summary.append(left, right);
    row.append(summary);

    const body = document.createElement('div');
    body.className = 'accordion-body';

    if (probe?.resolvedPath || probe?.error) {
      const info = document.createElement('div');
      info.className = 'probe-info mono';
      info.textContent = probe.installed
        ? t('settings.probe_path', { path: probe.resolvedPath || '' })
        : t('settings.probe_error', { error: probe.error || t('settings.probe_binary_not_found') });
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

    const displayField = document.createElement('div');
    displayField.className = 'field field-wide';
    const displayLabel = document.createElement('label');
    displayLabel.htmlFor = `h-display-${h.id}`;
    displayLabel.textContent = t('settings.display_name');
    const displayInput = document.createElement('input');
    displayInput.type = 'text';
    displayInput.id = `h-display-${h.id}`;
    displayInput.value = h.displayName;
    displayInput.autocapitalize = 'none';
    displayInput.spellcheck = false;
    displayInput.addEventListener('input', () => {
      h.displayName = displayInput.value.trim() || h.id;
      titleSpan.textContent = h.displayName;
      cb.setAttribute('aria-label', t('settings.enable_harness_aria', { name: h.displayName }));
      syncRawJson();
    });
    displayInput.addEventListener('change', () => {
      renderModelsEditor(cfg);
    });
    displayInput.addEventListener('blur', () => {
      if (!displayInput.value.trim()) displayInput.value = h.displayName;
    });
    displayField.append(displayLabel, displayInput);
    grid.append(displayField);

    const cmdPlaceholder =
      h.type === 'acp' ? t('settings.cmd_acp_placeholder') : t('settings.cmd_auto_detect');
    const argsPlaceholder =
      h.type === 'acp' ? t('settings.args_acp_placeholder') : '--flag value';

    grid.append(
      makeTextField(`h-cmd-${h.id}`, t('settings.cmd_override'), h.command || '', cmdPlaceholder, (v) => {
        h.command = v.trim() || undefined;
      }),
      makeTextField(`h-args-${h.id}`, t('settings.extra_args'), formatArgsText(h.extraArgs), argsPlaceholder, (v) => {
        const parsed = parseArgsText(v);
        h.extraArgs = parsed.length ? parsed : undefined;
      }),
    );

    if (h.type !== 'custom' && h.type !== 'acp') {
      const transportField = document.createElement('div');
      transportField.className = 'field field-wide';
      const tl = document.createElement('label');
      tl.htmlFor = `h-transport-${h.id}`;
      tl.textContent = t('settings.transport');
      const tSel = document.createElement('select');
      tSel.id = `h-transport-${h.id}`;
      const transportOptions: Array<{ value: 'auto' | 'bidirectional' | 'oneshot'; label: string }> = [
        { value: 'auto', label: t('settings.transport_auto') },
        { value: 'bidirectional', label: t('settings.transport_bidi') },
        { value: 'oneshot', label: t('settings.transport_oneshot') },
      ];
      for (const opt of transportOptions) {
        const o = document.createElement('option');
        o.value = opt.value;
        o.textContent = opt.label;
        tSel.append(o);
      }
      tSel.value = h.transport || 'auto';
      tSel.addEventListener('change', () => {
        const val = tSel.value as 'auto' | 'bidirectional' | 'oneshot';
        h.transport = val === 'auto' ? undefined : val;
        syncRawJson();
      });
      transportField.append(tl, tSel);
      grid.append(transportField);
    }

    if (h.type === 'custom') {
      grid.append(
        makeTextField(`h-tpl-${h.id}`, t('settings.args_template'), formatArgsText(h.argsTemplate), '--model {{model}} {{prompt}}', (v) => {
          h.argsTemplate = parseArgsText(v);
        }),
        makeTextField(`h-rtpl-${h.id}`, t('settings.resume_template'), formatArgsText(h.resumeArgsTemplate), '--resume {{session_id}}', (v) => {
          const parsed = parseArgsText(v);
          h.resumeArgsTemplate = parsed.length ? parsed : undefined;
        }),
      );

      const modeField = document.createElement('div');
      modeField.className = 'field';
      const ml = document.createElement('label');
      ml.htmlFor = `h-pmode-${h.id}`;
      ml.textContent = t('settings.prompt_delivery');
      const sel = document.createElement('select');
      sel.id = `h-pmode-${h.id}`;
      const promptModeOptions: Array<{ value: 'stdin' | 'arg'; label: string }> = [
        { value: 'stdin', label: t('settings.prompt_mode_stdin') },
        { value: 'arg', label: t('settings.prompt_mode_arg') },
      ];
      for (const opt of promptModeOptions) {
        const o = document.createElement('option');
        o.value = opt.value;
        o.textContent = opt.label;
        sel.append(o);
      }
      sel.value = h.promptMode || 'stdin';
      sel.addEventListener('change', () => {
        h.promptMode = sel.value as 'stdin' | 'arg';
        syncRawJson();
      });
      modeField.append(ml, sel);

      const outField = document.createElement('div');
      outField.className = 'field';
      const ol = document.createElement('label');
      ol.htmlFor = `h-omode-${h.id}`;
      ol.textContent = t('settings.output_mode');
      const oSel = document.createElement('select');
      oSel.id = `h-omode-${h.id}`;
      const outputModeOptions: Array<{ value: 'jsonl' | 'text'; label: string }> = [
        { value: 'jsonl', label: t('settings.output_mode_jsonl') },
        { value: 'text', label: t('settings.output_mode_text') },
      ];
      for (const opt of outputModeOptions) {
        const o = document.createElement('option');
        o.value = opt.value;
        o.textContent = opt.label;
        oSel.append(o);
      }
      oSel.value = h.outputMode || 'text';
      oSel.addEventListener('change', () => {
        h.outputMode = oSel.value as 'jsonl' | 'text';
        syncRawJson();
      });
      outField.append(ol, oSel);

      grid.append(modeField, outField);
    }

    body.append(grid);

    const envBlock = document.createElement('div');
    envBlock.className = 'env-editor-block';
    const envHead = document.createElement('div');
    envHead.className = 'env-editor-head';
    const envTitleWrap = document.createElement('div');
    envTitleWrap.className = 'env-editor-title-wrap';
    const envTitle = document.createElement('span');
    envTitle.className = 'effort-editor-label';
    envTitle.textContent = t('settings.env_vars');
    const envDesc = document.createElement('span');
    envDesc.className = 'effort-editor-hint';
    envDesc.textContent = t('settings.env_vars_desc');
    envTitleWrap.append(envTitle, envDesc);
    const addEnvBtn = document.createElement('button');
    addEnvBtn.type = 'button';
    addEnvBtn.className = 'ghost-btn compact-btn';
    addEnvBtn.textContent = t('settings.env_add');
    envHead.append(envTitleWrap, addEnvBtn);

    const envList = document.createElement('div');
    envList.className = 'env-editor-list';
    const envEmpty = document.createElement('p');
    envEmpty.className = 'env-empty-note';
    envEmpty.textContent = t('settings.env_empty');

    const envDraft: Array<{ key: string; value: string; masked: boolean }> = Object.entries(
      h.env || {},
    ).map(([k, v]) => ({
      key: k,
      value: v,
      masked: v === MASKED_ENV_VALUE,
    }));

    const commitEnvDraft = (): void => {
      const nextEnv: Record<string, string> = {};
      for (const entry of envDraft) {
        const trimmedKey = entry.key.trim();
        if (!trimmedKey) continue;
        nextEnv[trimmedKey] = entry.value;
      }
      h.env = Object.keys(nextEnv).length > 0 ? nextEnv : undefined;
      syncRawJson();
    };

    const renderEnvRows = (): void => {
      envList.replaceChildren();
      envEmpty.hidden = envDraft.length > 0;
      envDraft.forEach((entry, rowIdx) => {
        const envRow = document.createElement('div');
        envRow.className = 'env-row';

        const keyInp = document.createElement('input');
        keyInp.type = 'text';
        keyInp.className = 'mono';
        keyInp.value = entry.key;
        keyInp.placeholder = t('settings.env_key_placeholder');
        keyInp.setAttribute('aria-label', t('settings.env_key_placeholder'));
        keyInp.autocapitalize = 'none';
        keyInp.spellcheck = false;

        const valInp = document.createElement('input');
        valInp.type = 'text';
        valInp.className = 'mono';
        valInp.value = entry.value;
        valInp.placeholder = t('settings.env_value_placeholder');
        valInp.setAttribute('aria-label', t('settings.env_value_placeholder'));
        valInp.autocapitalize = 'none';
        valInp.spellcheck = false;
        if (entry.masked) {
          valInp.dataset.masked = 'true';
          valInp.title = t('settings.env_masked_hint');
        }

        keyInp.addEventListener('input', () => {
          const prevKey = entry.key;
          entry.key = keyInp.value;
          // Renaming a masked key invalidates its server-side placeholder mapping,
          // so clear the masked value to avoid failing save with an unresolved secret.
          if (entry.masked && entry.key.trim() !== prevKey.trim()) {
            entry.masked = false;
            entry.value = '';
            valInp.value = '';
            delete valInp.dataset.masked;
            valInp.removeAttribute('title');
          }
          commitEnvDraft();
        });

        valInp.addEventListener('input', () => {
          entry.value = valInp.value;
          if (entry.masked) {
            entry.masked = false;
            delete valInp.dataset.masked;
            valInp.removeAttribute('title');
          }
          commitEnvDraft();
        });

        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'icon-btn env-remove-btn';
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('width', '13');
        svg.setAttribute('height', '13');
        svg.setAttribute('viewBox', '0 0 16 16');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('aria-hidden', 'true');
        const path = document.createElementNS(svgNS, 'path');
        path.setAttribute('d', 'M4 4l8 8M12 4l-8 8');
        path.setAttribute('stroke', 'currentColor');
        path.setAttribute('stroke-width', '1.6');
        path.setAttribute('stroke-linecap', 'round');
        svg.append(path);
        rmBtn.append(svg);
        rmBtn.setAttribute('aria-label', t('settings.env_remove'));
        rmBtn.title = t('settings.env_remove');
        rmBtn.addEventListener('click', () => {
          envDraft.splice(rowIdx, 1);
          commitEnvDraft();
          renderEnvRows();
        });

        envRow.append(keyInp, valInp, rmBtn);
        envList.append(envRow);
      });
    };

    addEnvBtn.addEventListener('click', () => {
      envDraft.push({ key: '', value: '', masked: false });
      renderEnvRows();
      const inputs = envList.querySelectorAll<HTMLInputElement>('.env-row input[type="text"]');
      const target = inputs[inputs.length - 2];
      target?.focus();
    });

    renderEnvRows();
    envBlock.append(envHead, envEmpty, envList);
    body.append(envBlock);

    if (h.type === 'dsh') {
      const dshOpts = document.createElement('div');
      dshOpts.className = 'switch-stack';
      const makeDshToggle = (
        id: string,
        titleText: string,
        descText: string,
        checked: boolean,
        onChange: (v: boolean) => void,
      ) => {
        const lbl = document.createElement('label');
        lbl.className = 'inline-switch-row';
        const txt = document.createElement('span');
        txt.className = 'switch-text';
        const t = document.createElement('span');
        t.className = 'switch-title';
        t.textContent = titleText;
        const d = document.createElement('span');
        d.className = 'switch-desc';
        d.textContent = descText;
        txt.append(t, d);
        const inp = document.createElement('input');
        inp.type = 'checkbox';
        inp.id = id;
        inp.className = 'toggle-switch';
        inp.checked = checked;
        inp.addEventListener('change', () => {
          onChange(inp.checked);
          syncRawJson();
        });
        lbl.append(txt, inp);
        return lbl;
      };
      dshOpts.append(
        makeDshToggle(
          `h-dsh-creds-${h.id}`,
          t('settings.dsh_creds'),
          t('settings.dsh_creds_desc'),
          h.inheritLocalCredentials === true,
          (v) => {
            h.inheritLocalCredentials = v || undefined;
          },
        ),
        makeDshToggle(
          `h-dsh-desktop-${h.id}`,
          t('settings.dsh_desktop'),
          t('settings.dsh_desktop_desc'),
          h.inheritDesktopProviders === true,
          (v) => {
            h.inheritDesktopProviders = v || undefined;
          },
        ),
      );
      body.append(dshOpts);
    }

    if (h.type === 'claude') {
      const claudeOpts = document.createElement('div');
      claudeOpts.className = 'switch-list';
      claudeOpts.style.marginTop = '8px';
      const lbl = document.createElement('label');
      lbl.className = 'inline-switch-row';
      const txt = document.createElement('span');
      txt.className = 'switch-text';
      const tEl = document.createElement('span');
      tEl.className = 'switch-title';
      tEl.textContent = t('settings.claude_full_access');
      const dEl = document.createElement('span');
      dEl.className = 'switch-desc';
      dEl.textContent = t('settings.claude_full_access_desc');
      txt.append(tEl, dEl);
      const inp = document.createElement('input');
      inp.type = 'checkbox';
      inp.id = `h-claude-full-access-${h.id}`;
      inp.className = 'toggle-switch';
      inp.checked = h.allowFullAccess === true;
      inp.addEventListener('change', () => {
        h.allowFullAccess = inp.checked || undefined;
        syncRawJson();
      });
      lbl.append(txt, inp);
      claudeOpts.append(lbl);
      body.append(claudeOpts);
    }

    if (h.type === 'pi') {
      const piOpts = document.createElement('div');
      piOpts.className = 'switch-list';
      piOpts.style.marginTop = '8px';
      const lbl = document.createElement('label');
      lbl.className = 'inline-switch-row';
      const txt = document.createElement('span');
      txt.className = 'switch-text';
      const tEl = document.createElement('span');
      tEl.className = 'switch-title';
      tEl.textContent = t('settings.pi_win_full_access');
      const dEl = document.createElement('span');
      dEl.className = 'switch-desc';
      dEl.textContent = t('settings.pi_win_full_access_desc');
      txt.append(tEl, dEl);
      const inp = document.createElement('input');
      inp.type = 'checkbox';
      inp.id = `h-pi-win-full-access-${h.id}`;
      inp.className = 'toggle-switch';
      inp.checked = h.mapWorkspaceWriteToFullAccess === true;
      inp.addEventListener('change', () => {
        h.mapWorkspaceWriteToFullAccess = inp.checked || undefined;
        syncRawJson();
      });
      lbl.append(txt, inp);
      piOpts.append(lbl);
      body.append(piOpts);
    }

    const canRemove = h.type === 'custom' || h.type === 'acp' || h.userAdded === true;
    if (canRemove) {
      const foot = document.createElement('div');
      foot.className = 'accordion-body-footer';
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'danger-btn';
      const isStockNative = STOCK_NATIVE_HARNESS_IDS.has(h.id) && h.type !== 'custom' && h.type !== 'acp';
      // Built-in CLIs are reset to their stock (disabled, undetected) state
      // instead of being deleted, so they reappear automatically once installed.
      delBtn.textContent = t('settings.remove_harness');
      delBtn.addEventListener('click', () => {
        openHarnessIds.delete(h.id);
        if (isStockNative && cfg.models.some((m) => m.harness === h.id)) {
          h.userAdded = undefined;
          h.enabled = false;
          h.command = undefined;
          h.extraArgs = undefined;
          h.env = undefined;
          h.allowFullAccess = undefined;
          h.mapWorkspaceWriteToFullAccess = undefined;
          h.inheritLocalCredentials = undefined;
          h.inheritDesktopProviders = undefined;
          h.transport = undefined;
          // Revert models that were flagged userAdded when this built-in CLI
          // was added via "+ Add", so they no longer count as manual entries.
          for (const m of cfg.models) {
            if (m.harness === h.id && STOCK_MODEL_KEYS.has(`${m.id}\0${m.harness}\0${m.model}`)) {
              m.userAdded = undefined;
            }
          }
        } else {
          const dependentModels = cfg.models.filter((m) => m.harness === h.id);
          if (dependentModels.length > 0 && cfg.models.length - dependentModels.length <= 0) {
            showBanner(t('settings.cannot_remove_harness'), 'error');
            return;
          }
          if (dependentModels.length > 0) {
            const removedIds = new Set(dependentModels.map((m) => m.id));
            for (const id of removedIds) openModelIds.delete(id);
            cfg.models = cfg.models.filter((m) => m.harness !== h.id);
            repairModelReferences(cfg, removedIds);
          }
          delete cfg.harnesses[h.id];
        }
        renderSettings(cfg);
        if (!el.discoverPanel.hidden) renderDiscoverPanel();
      });
      foot.append(delBtn);
      body.append(foot);
    }

    row.append(body);
    el.harnessesEditor.append(row);
  }

  if (hiddenCount > 0) {
    const note = document.createElement('p');
    note.className = 'hidden-summary-note';
    note.textContent = t('settings.use_add_manually');
    el.harnessesEditor.append(note);
  }
}

function renderModelsEditor(cfg: UserConfig): void {
  el.modelsEditor.replaceChildren();
  const visibleHarnessIds = Object.values(cfg.harnesses)
    .filter((h) => isHarnessVisible(h))
    .map((h) => h.id);
  const visibleModels = cfg.models.filter((m) => isModelVisible(cfg, m));
  const hiddenModelCount = cfg.models.length - visibleModels.length;

  visibleModels.forEach((m, idx) => {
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

    const warnBadge = document.createElement('span');
    warnBadge.className = 'status-badge';
    warnBadge.dataset.status = 'warning';
    warnBadge.textContent = t('settings.not_in_catalog');

    const effortBadge = document.createElement('span');
    effortBadge.className = 'effort-summary-badge';
    const syncEffortSummaryBadge = () => {
      const txt = formatEffortSummaryBadge(m);
      effortBadge.textContent = txt;
      effortBadge.title = txt;
      effortBadge.hidden = !txt;
    };
    syncEffortSummaryBadge();

    const roleBadge = document.createElement('span');
    roleBadge.className = 'status-badge';
    roleBadge.textContent = formatModelRoleLabel(m.role, true);

    const chevron = document.createElement('span');
    chevron.className = 'accordion-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.textContent = '›';

    const right = document.createElement('div');
    right.className = 'accordion-right';
    right.append(warnBadge, effortBadge, roleBadge, chevron);

    summary.append(left, right);
    row.append(summary);

    const body = document.createElement('div');
    body.className = 'accordion-body';

    const warnNote = document.createElement('p');
    warnNote.className = 'model-catalog-warning';

    const syncCatalogWarning = () => {
      const missing = isModelMissingFromLocalCatalog(m);
      warnBadge.hidden = !missing;
      warnNote.hidden = !missing;
      if (missing) {
        const harnessLabel = cfg.harnesses[m.harness]?.displayName || m.harness;
        const msg = t('settings.not_in_catalog_note', { model: m.model || t('settings.empty_value'), harness: harnessLabel });
        warnBadge.title = msg;
        warnNote.textContent = msg;
      }
    };
    syncCatalogWarning();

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
    hl.textContent = t('settings.harness_label');
    const hSel = document.createElement('select');
    hSel.id = `m-harness-${idx}`;
    const harnessChoices = visibleHarnessIds.includes(m.harness)
      ? visibleHarnessIds
      : [...visibleHarnessIds, ...(cfg.harnesses[m.harness] ? [m.harness] : [])];
    for (const hid of harnessChoices) {
      const o = document.createElement('option');
      o.value = hid;
      o.textContent = `${cfg.harnesses[hid].displayName} (${hid})`;
      hSel.append(o);
    }
    hSel.value = m.harness;
    let onHarnessChangedForEffort: (() => void) | null = null;
    hSel.addEventListener('change', () => {
      m.harness = hSel.value;
      syncCatalogWarning();
      onHarnessChangedForEffort?.();
      renderProfileSelects(cfg);
      if (!el.discoverPanel.hidden) renderDiscoverPanel();
      syncRawJson();
    });
    harnessField.append(hl, hSel);

    const roleField = document.createElement('div');
    roleField.className = 'field';
    const rl = document.createElement('label');
    rl.htmlFor = `m-role-${idx}`;
    rl.textContent = t('settings.role_label');
    const rSel = document.createElement('select');
    rSel.id = `m-role-${idx}`;
    for (const r of ['execution', 'advisor', 'both'] as const) {
      const o = document.createElement('option');
      o.value = r;
      o.textContent = formatModelRoleLabel(r);
      rSel.append(o);
    }
    rSel.value = normalizeModelRole(m.role);
    let onRoleChangedForEffort: ((nextRole: ModelRole) => void) | null = null;
    rSel.addEventListener('change', () => {
      const nextRole = rSel.value as ModelRole;
      m.role = nextRole;
      roleBadge.textContent = formatModelRoleLabel(m.role, true);
      onRoleChangedForEffort?.(nextRole);
      renderProfileSelects(cfg);
      syncRawJson();
    });
    roleField.append(rl, rSel);

    let committedId = m.id;

    // Interactive per-model thinking effort selector (unified or split by Execution / Advisor role when role === 'both')
    const effortBlock = document.createElement('div');
    effortBlock.className = 'field field-wide effort-editor-block';

    const effortHead = document.createElement('div');
    effortHead.className = 'effort-editor-head';
    const effortTitle = document.createElement('span');
    effortTitle.className = 'effort-editor-label';
    effortTitle.textContent = t('settings.allowed_efforts');

    const splitLabel = document.createElement('label');
    splitLabel.className = 'effort-split-toggle';
    const splitCheckbox = document.createElement('input');
    splitCheckbox.type = 'checkbox';
    splitCheckbox.id = `m-effort-split-${idx}`;
    const initialCanSplit = normalizeModelRole(m.role) === 'both';
    splitLabel.hidden = !initialCanSplit;
    splitCheckbox.checked = initialCanSplit && hasRoleEfforts(m);
    const splitText = document.createElement('span');
    splitText.textContent = t('settings.effort_split_by_role');
    splitLabel.append(splitCheckbox, splitText);

    effortHead.append(effortTitle, splitLabel);

    const effortHint = document.createElement('p');
    effortHint.className = 'effort-editor-hint';
    effortHint.textContent = t('settings.allowed_efforts_hint');

    const effortContent = document.createElement('div');
    effortContent.className = 'effort-editor-content';

    effortBlock.append(effortHead, effortHint, effortContent);

    const availableChoices = (): string[] => {
      const raw =
        m.supportedEfforts && m.supportedEfforts.length > 0
          ? m.supportedEfforts
          : [...ALL_REASONING_EFFORTS];
      return [...new Set(raw)];
    };

    const isEffortControlHiddenForHarness = (): boolean => {
      const hType = cfg.harnesses[m.harness]?.type;
      return Boolean(
        hType &&
          EFFORT_UNSUPPORTED_HARNESS_TYPES.has(hType) &&
          !(m.supportedEfforts && m.supportedEfforts.length > 0) &&
          !(m.allowedEfforts && m.allowedEfforts.length > 0) &&
          !m.defaultEffort &&
          !hasRoleEfforts(m),
      );
    };

    const reconcileScopeEfforts = (target: RoleEffortConfig, choices: string[]): void => {
      if (target.allowedEfforts) {
        const filtered = choices.filter((e) => target.allowedEfforts!.includes(e));
        // Preserve explicit allowedEfforts locks even when supportedEfforts narrows to match them
        // (avoids silently broadening if supportedEfforts is later expanded again).
        target.allowedEfforts = filtered.length > 0 ? filtered : undefined;
      }
      // null means unconstrained (neither allowedEfforts nor supportedEfforts is set):
      // backend permits free-form defaultEffort and userGatedEfforts in this mode.
      const effective: string[] | null =
        target.allowedEfforts && target.allowedEfforts.length > 0
          ? [...new Set(target.allowedEfforts)]
          : m.supportedEfforts && m.supportedEfforts.length > 0
            ? [...new Set(m.supportedEfforts)]
            : null;
      if (effective !== null) {
        if (target.userGatedEfforts) {
          const gated = effective.filter((e) => target.userGatedEfforts!.includes(e));
          target.userGatedEfforts = gated.length > 0 ? gated : undefined;
        }
        const explicitlyLockedSingle =
          target.allowedEfforts?.length === 1 && effective.length === 1;
        if (explicitlyLockedSingle) {
          target.defaultEffort = effective[0];
        } else if (target.defaultEffort && !effective.includes(target.defaultEffort)) {
          target.defaultEffort =
            effective.find((e) => !(target.userGatedEfforts ?? []).includes(e)) ?? undefined;
        }
      }
      // Never allow defaultEffort to remain user-gated (prevents deadlocking default calls).
      if (target.defaultEffort && target.userGatedEfforts?.includes(target.defaultEffort)) {
        const nextGated = target.userGatedEfforts.filter((e) => e !== target.defaultEffort);
        target.userGatedEfforts = nextGated.length > 0 ? nextGated : undefined;
      }
    };

    const reconcileEfforts = (onlyScope?: EffortEditorScope): void => {
      const choices = availableChoices();
      if (m.supportedEfforts) {
        const deduped = [...new Set(m.supportedEfforts)];
        m.supportedEfforts = deduped.length > 0 ? deduped : undefined;
      }
      if (!onlyScope || onlyScope === 'base') reconcileScopeEfforts(m, choices);
      if ((!onlyScope || onlyScope === 'execution') && m.roleEfforts?.execution) {
        reconcileScopeEfforts(m.roleEfforts.execution, choices);
      }
      if ((!onlyScope || onlyScope === 'advisor') && m.roleEfforts?.advisor) {
        reconcileScopeEfforts(m.roleEfforts.advisor, choices);
      }
    };

    const stablePickingId = () => m.id || committedId;

    const collapseRoleEffortsToBase = (preferredRole?: EffortRole): void => {
      if (!hasRoleEfforts(m)) return;
      const normRole = normalizeModelRole(m.role);
      const targetRole: EffortRole =
        preferredRole ?? (normRole === 'advisor' ? 'advisor' : 'execution');
      const roleOverride = m.roleEfforts?.[targetRole];
      if (roleOverride !== undefined) {
        const copied = cloneEffortFields(roleOverride);
        m.allowedEfforts = copied.allowedEfforts;
        m.defaultEffort = copied.defaultEffort;
        m.userGatedEfforts = copied.userGatedEfforts;
      }
      m.roleEfforts = undefined;
      clearedEffortPickingModels.delete(effortPickingKey(stablePickingId(), 'execution'));
      clearedEffortPickingModels.delete(effortPickingKey(stablePickingId(), 'advisor'));
    };

    const ensureScopeTarget = (scope: EffortEditorScope): RoleEffortConfig => {
      if (scope === 'base') {
        if (normalizeModelRole(m.role) !== 'both' && hasRoleEfforts(m)) {
          collapseRoleEffortsToBase();
        }
        return m;
      }
      if (!m.roleEfforts) m.roleEfforts = {};
      if (!m.roleEfforts[scope]) {
        m.roleEfforts[scope] = cloneEffortFields(m);
      }
      return m.roleEfforts[scope]!;
    };

    const buildEffortScopePanel = (scope: EffortEditorScope): HTMLElement => {
      const choices = availableChoices();
      const getPickingKey = () => effortPickingKey(stablePickingId(), scope);
      const isPickingEmpty = clearedEffortPickingModels.has(getPickingKey());
      const role = scope === 'base' ? undefined : scope;
      const inherited = Boolean(role && !m.roleEfforts?.[role]);
      const singlePolicy = role ? null : getSingleRoleEffortSource(m);
      const effectiveRole = role ?? singlePolicy?.effectiveRole;
      const sourceObj: RoleEffortConfig = role ? (m.roleEfforts?.[role] ?? m) : singlePolicy!.source;
      const effective = isPickingEmpty ? [] : getEffectiveModelEfforts(m, effectiveRole);
      const activeSet = new Set(
        isPickingEmpty
          ? []
          : sourceObj.allowedEfforts && sourceObj.allowedEfforts.length > 0
            ? sourceObj.allowedEfforts
            : m.supportedEfforts && m.supportedEfforts.length > 0
              ? m.supportedEfforts
              : [],
      );

      const container = document.createElement(role ? 'fieldset' : 'div');
      container.className = role ? 'effort-role-card' : 'effort-scope-panel';

      const scopeHead = document.createElement('div');
      scopeHead.className = 'effort-role-head';

      if (role) {
        const legend = document.createElement('legend');
        legend.className = 'sr-only';
        legend.textContent =
          role === 'execution'
            ? t('settings.effort_role_exec')
            : t('settings.effort_role_advisor');
        container.append(legend);

        const titleWrap = document.createElement('div');
        titleWrap.className = 'effort-role-title-wrap';
        const roleTag = document.createElement('span');
        roleTag.className = `effort-role-tag effort-role-tag-${role}`;
        roleTag.textContent =
          role === 'execution'
            ? t('settings.effort_role_exec')
            : t('settings.effort_role_advisor');
        titleWrap.append(roleTag);
        if (inherited) {
          const inh = document.createElement('span');
          inh.className = 'effort-role-inherited';
          inh.textContent = t('settings.effort_role_inherited');
          titleWrap.append(inh);
        }
        scopeHead.append(titleWrap);
      } else {
        const spacer = document.createElement('span');
        scopeHead.append(spacer);
      }

      const actions = document.createElement('div');
      actions.className = 'effort-editor-actions';
      const allBtn = document.createElement('button');
      allBtn.type = 'button';
      allBtn.className = 'effort-mini-btn';
      allBtn.dataset.effortFocus = `all:${scope}`;
      allBtn.textContent = t('settings.efforts_all');
      allBtn.addEventListener('click', () => {
        clearedEffortPickingModels.delete(getPickingKey());
        const target = ensureScopeTarget(scope);
        target.allowedEfforts = m.supportedEfforts?.length ? undefined : [...ALL_REASONING_EFFORTS];
        reconcileEfforts(scope);
        syncEffortSummaryBadge();
        renderEffortControls();
        renderProfileSelects(cfg);
        syncRawJson();
      });
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'effort-mini-btn';
      clearBtn.dataset.effortFocus = `clear:${scope}`;
      clearBtn.textContent = t('settings.efforts_clear');
      clearBtn.addEventListener('click', () => {
        // Visual-only picking state: preserves existing config until 1+ pills or All is chosen.
        clearedEffortPickingModels.add(getPickingKey());
        renderEffortControls();
      });
      actions.append(allBtn, clearBtn);
      scopeHead.append(actions);

      const pillsRow = document.createElement('div');
      pillsRow.className = 'effort-pills-row';
      pillsRow.setAttribute('role', 'group');
      pillsRow.setAttribute(
        'aria-label',
        role
          ? `${t('settings.allowed_efforts')} (${role === 'execution' ? t('settings.effort_role_exec') : t('settings.effort_role_advisor')})`
          : t('settings.allowed_efforts'),
      );

      for (const eff of choices) {
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'effort-pill';
        pill.dataset.effortFocus = `pill:${scope}:${eff}`;
        const isOn = activeSet.has(eff);
        pill.setAttribute('aria-pressed', String(isOn));
        const effLabel = formatEffortLabel(eff);
        pill.textContent = effLabel;
        if (effLabel.toLowerCase() !== eff.toLowerCase()) {
          pill.title = `${effLabel} (${eff})`;
        }
        pill.addEventListener('click', () => {
          const currentKey = getPickingKey();
          const wasPickingEmpty = clearedEffortPickingModels.delete(currentKey);
          const next = new Set(wasPickingEmpty ? [] : activeSet);
          if (next.has(eff)) next.delete(eff);
          else next.add(eff);
          const ordered = choices.filter((item) => next.has(item));
          if (ordered.length === 0) {
            clearedEffortPickingModels.add(currentKey);
          } else {
            const target = ensureScopeTarget(scope);
            if (m.supportedEfforts?.length && ordered.length === choices.length) {
              target.allowedEfforts = undefined;
            } else {
              target.allowedEfforts = ordered;
            }
          }
          if (!clearedEffortPickingModels.has(currentKey)) {
            reconcileEfforts(scope);
          }
          syncEffortSummaryBadge();
          renderEffortControls();
          renderProfileSelects(cfg);
          syncRawJson();
        });
        pillsRow.append(pill);
      }

      const subgrid = document.createElement('div');
      subgrid.className = 'effort-subgrid';

      const defEffWrap = document.createElement('div');
      defEffWrap.className = 'field';
      const defEffLabel = document.createElement('label');
      defEffLabel.htmlFor = `m-defeff-${idx}-${scope}`;
      defEffLabel.textContent = t('settings.default_effort');
      const defEffSelect = document.createElement('select');
      defEffSelect.id = `m-defeff-${idx}-${scope}`;
      defEffSelect.dataset.effortFocus = `default:${scope}`;

      const defOptions =
        effective.length > 0
          ? effective
          : !isPickingEmpty && sourceObj.defaultEffort
            ? [sourceObj.defaultEffort]
            : [];
      const singleLocked = Boolean(
        !isPickingEmpty && sourceObj.allowedEfforts?.length === 1 && effective.length === 1,
      );
      if (defOptions.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = t('settings.effort_cli_default');
        defEffSelect.append(opt);
        defEffSelect.value = '';
        defEffSelect.disabled = true;
      } else {
        if (!singleLocked) {
          const autoOpt = document.createElement('option');
          autoOpt.value = '';
          autoOpt.textContent = t('settings.effort_cli_default');
          defEffSelect.append(autoOpt);
        }
        for (const eff of defOptions) {
          const opt = document.createElement('option');
          opt.value = eff;
          opt.textContent = formatEffortLabel(eff);
          defEffSelect.append(opt);
        }
        defEffSelect.value =
          singleLocked
            ? defOptions[0]
            : (sourceObj.defaultEffort && defOptions.includes(sourceObj.defaultEffort)
                ? sourceObj.defaultEffort
                : '');
        defEffSelect.disabled = singleLocked;
      }
      defEffSelect.addEventListener('change', () => {
        const target = ensureScopeTarget(scope);
        target.defaultEffort = defEffSelect.value || undefined;
        reconcileEfforts(scope);
        syncEffortSummaryBadge();
        renderEffortControls();
        renderProfileSelects(cfg);
        syncRawJson();
      });
      defEffWrap.append(defEffLabel, defEffSelect);

      const gatedWrap = document.createElement('div');
      gatedWrap.className = 'field';
      const gatedLabel = document.createElement('span');
      gatedLabel.className = 'effort-editor-label';
      gatedLabel.textContent = t('settings.user_gated_efforts');
      const gatedPillsRow = document.createElement('div');
      gatedPillsRow.className = 'effort-pills-row';
      gatedPillsRow.setAttribute('role', 'group');
      gatedPillsRow.setAttribute('aria-label', t('settings.user_gated_efforts'));
      const gatedHint = document.createElement('p');
      gatedHint.className = 'effort-editor-hint';
      gatedHint.textContent = t('settings.user_gated_efforts_hint');

      const gatedSet = new Set(sourceObj.userGatedEfforts ?? []);
      const gatedChoices =
        effective.length > 0
          ? effective
          : !isPickingEmpty && gatedSet.size > 0
            ? [...new Set([...choices, ...gatedSet])]
            : [];
      gatedWrap.hidden = gatedChoices.length === 0 || singleLocked;
      if (!gatedWrap.hidden) {
        const curDefault = sourceObj.defaultEffort || '';
        for (const eff of gatedChoices) {
          const pill = document.createElement('button');
          pill.type = 'button';
          pill.className = 'effort-pill effort-pill-gated';
          pill.dataset.effortFocus = `gated:${scope}:${eff}`;
          const isGated = gatedSet.has(eff);
          pill.setAttribute('aria-pressed', String(isGated));
          pill.disabled = eff === curDefault;
          const gatedLabelText = formatEffortLabel(eff);
          pill.textContent = gatedLabelText;
          if (gatedLabelText.toLowerCase() !== eff.toLowerCase()) {
            pill.title = `${gatedLabelText} (${eff})`;
          }
          pill.addEventListener('click', () => {
            const target = ensureScopeTarget(scope);
            const next = new Set(target.userGatedEfforts ?? []);
            if (next.has(eff)) next.delete(eff);
            else next.add(eff);
            const ordered = gatedChoices.filter(
              (item) => next.has(item) && item !== (target.defaultEffort || ''),
            );
            target.userGatedEfforts = ordered.length > 0 ? ordered : undefined;
            syncEffortSummaryBadge();
            renderEffortControls();
            renderProfileSelects(cfg);
            syncRawJson();
          });
          gatedPillsRow.append(pill);
        }
      }
      gatedWrap.append(gatedLabel, gatedPillsRow, gatedHint);

      subgrid.append(defEffWrap, gatedWrap);
      container.append(scopeHead, pillsRow, subgrid);
      return container;
    };

    const renderEffortControls = (): void => {
      effortBlock.hidden = isEffortControlHiddenForHarness();
      if (effortBlock.hidden) return;
      const activeEl =
        typeof document !== 'undefined' &&
        document.activeElement &&
        typeof effortContent.contains === 'function' &&
        effortContent.contains(document.activeElement)
          ? (document.activeElement as HTMLElement)
          : null;
      const focusKey = activeEl?.dataset?.effortFocus ?? null;
      const canSplitByRole = normalizeModelRole(m.role) === 'both';
      splitLabel.hidden = !canSplitByRole;
      const splitActive = canSplitByRole && hasRoleEfforts(m);
      splitCheckbox.checked = splitActive;
      effortContent.replaceChildren();
      if (splitActive) {
        effortContent.className = 'effort-editor-content effort-role-grid';
        effortContent.append(
          buildEffortScopePanel('execution'),
          buildEffortScopePanel('advisor'),
        );
      } else {
        effortContent.className = 'effort-editor-content';
        effortContent.append(buildEffortScopePanel('base'));
      }
      if (focusKey && typeof effortContent.querySelectorAll === 'function') {
        const focusables = Array.from(
          effortContent.querySelectorAll<HTMLElement>('[data-effort-focus]'),
        );
        const isEnabled = (node: HTMLElement) =>
          !(node as HTMLButtonElement | HTMLSelectElement).disabled;
        const exact = focusables.find(
          (node) => node.dataset.effortFocus === focusKey && isEnabled(node),
        );
        const target =
          exact ??
          (() => {
            const scope = focusKey.split(':')[1] || 'base';
            return (
              focusables.find(
                (node) =>
                  (node.dataset.effortFocus === `default:${scope}` ||
                    node.dataset.effortFocus?.startsWith(`pill:${scope}:`)) &&
                  isEnabled(node),
              ) ?? focusables.find(isEnabled)
            );
          })();
        if (target && typeof target.focus === 'function') {
          target.focus({ preventScroll: true });
        }
      }
    };

    splitCheckbox.addEventListener('change', () => {
      if (normalizeModelRole(m.role) !== 'both') {
        splitCheckbox.checked = false;
        return;
      }
      if (splitCheckbox.checked) {
        m.roleEfforts = {
          execution: cloneEffortFields(m),
          advisor: cloneEffortFields(m),
        };
        clearedEffortPickingModels.delete(effortPickingKey(stablePickingId(), 'base'));
      } else {
        const hasBase =
          Boolean(m.allowedEfforts?.length) ||
          Boolean(m.defaultEffort) ||
          Boolean(m.userGatedEfforts?.length);
        if (!hasBase) {
          const fallbackSrc = m.roleEfforts?.execution ?? m.roleEfforts?.advisor;
          if (fallbackSrc) {
            const copied = cloneEffortFields(fallbackSrc);
            m.allowedEfforts = copied.allowedEfforts;
            m.defaultEffort = copied.defaultEffort;
            m.userGatedEfforts = copied.userGatedEfforts;
          }
        }
        m.roleEfforts = undefined;
        clearedEffortPickingModels.delete(effortPickingKey(stablePickingId(), 'execution'));
        clearedEffortPickingModels.delete(effortPickingKey(stablePickingId(), 'advisor'));
      }
      reconcileEfforts();
      syncEffortSummaryBadge();
      renderEffortControls();
      renderProfileSelects(cfg);
      syncRawJson();
    });

    onRoleChangedForEffort = (nextRole: ModelRole) => {
      if (nextRole !== 'both' && hasRoleEfforts(m)) {
        collapseRoleEffortsToBase(nextRole);
        clearedEffortPickingModels.delete(effortPickingKey(stablePickingId(), 'base'));
      }
      reconcileEfforts();
      syncEffortSummaryBadge();
      renderEffortControls();
    };

    onHarnessChangedForEffort = () => {
      renderEffortControls();
      syncEffortSummaryBadge();
    };
    renderEffortControls();

    const supportedEffortsField = document.createElement('div');
    supportedEffortsField.className = 'field';
    const supEffLabel = document.createElement('label');
    supEffLabel.htmlFor = `m-efforts-${idx}`;
    supEffLabel.textContent = t('settings.supported_efforts_csv');
    const supEffInput = document.createElement('input');
    supEffInput.type = 'text';
    supEffInput.id = `m-efforts-${idx}`;
    supEffInput.value = (m.supportedEfforts || []).join(', ');
    supEffInput.autocapitalize = 'none';
    supEffInput.spellcheck = false;
    supEffInput.addEventListener('change', () => {
      const tokens = parseCsv(supEffInput.value);
      const invalid = tokens.filter(
        (token) => !(ALL_REASONING_EFFORTS as readonly string[]).includes(token),
      );
      if (invalid.length > 0) {
        showBanner(
          t('settings.unknown_effort_values', {
            invalid: invalid.join(', '),
            expected: ALL_REASONING_EFFORTS.join(', '),
          }),
          'error',
        );
        supEffInput.value = (m.supportedEfforts || []).join(', ');
        return;
      }
      const deduped = [...new Set(tokens)];
      if (deduped.length > 0) {
        const conflicts: string[] = [];
        const checkLocked = (label: string, target?: RoleEffortConfig) => {
          if (target?.allowedEfforts && target.allowedEfforts.length > 0) {
            if (!target.allowedEfforts.some((e) => deduped.includes(e))) {
              conflicts.push(label);
            }
          }
        };
        if (normalizeModelRole(m.role) === 'both') {
          checkLocked(t('settings.effort_scope_base'), m);
          checkLocked(t('settings.effort_role_exec'), m.roleEfforts?.execution);
          checkLocked(t('settings.effort_role_advisor'), m.roleEfforts?.advisor);
        } else {
          const { source } = getSingleRoleEffortSource(m);
          checkLocked(t('settings.effort_scope_base'), source);
        }
        if (conflicts.length > 0) {
          showBanner(
            t('settings.cannot_remove_allowed_efforts', { scopes: conflicts.join(', ') }),
            'error',
          );
          supEffInput.value = (m.supportedEfforts || []).join(', ');
          return;
        }
      }
      if (normalizeModelRole(m.role) !== 'both' && hasRoleEfforts(m)) {
        collapseRoleEffortsToBase();
      }
      m.supportedEfforts = deduped.length > 0 ? deduped : undefined;
      supEffInput.value = deduped.join(', ');
      clearModelPickingKeys(stablePickingId());
      reconcileEfforts();
      syncEffortSummaryBadge();
      renderEffortControls();
      renderProfileSelects(cfg);
      syncRawJson();
    });
    supportedEffortsField.append(supEffLabel, supEffInput);

    const sandboxField = document.createElement('div');
    sandboxField.className = 'field';
    const sbLabel = document.createElement('label');
    sbLabel.htmlFor = `m-sandbox-${idx}`;
    sbLabel.textContent = t('settings.model_default_sandbox');
    const sbSelect = document.createElement('select');
    sbSelect.id = `m-sandbox-${idx}`;
    const sandboxOptions: Array<{
      value: '' | 'workspace-write' | 'read-only' | 'danger-full-access';
      label: string;
    }> = [
      { value: '', label: t('settings.sb_inherit_global') },
      { value: 'workspace-write', label: t('settings.sb_workspace_write') },
      { value: 'read-only', label: t('settings.sb_read_only') },
      { value: 'danger-full-access', label: t('settings.sb_full_access') },
    ];
    for (const opt of sandboxOptions) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.label;
      sbSelect.append(o);
    }
    sbSelect.value = m.defaultSandbox || '';
    sbSelect.addEventListener('change', () => {
      m.defaultSandbox = (sbSelect.value as 'read-only' | 'workspace-write' | 'danger-full-access') || undefined;
      syncRawJson();
    });
    sandboxField.append(sbLabel, sbSelect);

    grid.append(
      addInput('id', t('settings.profile_id'), m.id, (v) => {
        const prev = m.id;
        const next = v.trim();
        m.id = next;
        if (openModelIds.delete(prev) && next) openModelIds.add(next);
        if (next && committedId && next !== committedId) {
          renameModelPickingKeys(committedId, next);
          repairModelReferences(cfg, new Set(), { from: committedId, to: next });
          committedId = next;
        }
        renderProfileSelects(cfg);
      }),
      addInput('label', t('settings.label'), m.label, (v) => {
        m.label = v;
        titleSpan.textContent = m.label || m.id;
        renderProfileSelects(cfg);
      }),
      harnessField,
      addInput('slug', t('settings.model_slug'), m.model, (v) => {
        m.model = v.trim();
        subSpan.textContent = m.model;
        syncCatalogWarning();
        renderProfileSelects(cfg);
        if (!el.discoverPanel.hidden) renderDiscoverPanel();
      }),
      roleField,
      sandboxField,
      addInput('aliases', t('settings.aliases_csv'), (m.aliases || []).join(', '), (v) => {
        const list = parseCsv(v);
        m.aliases = list.length ? list : undefined;
        syncCatalogWarning();
        renderProfileSelects(cfg);
        if (!el.discoverPanel.hidden) renderDiscoverPanel();
      }),
      effortBlock,
      supportedEffortsField,
    );

    const foot = document.createElement('div');
    foot.className = 'accordion-body-footer';
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'danger-btn';
    delBtn.textContent = t('settings.delete_profile');
    delBtn.addEventListener('click', () => {
      if (cfg.models.length <= 1) {
        showBanner(t('settings.cannot_delete_last_profile'), 'error');
        return;
      }
      openModelIds.delete(m.id);
      clearModelPickingKeys(m.id);
      const realIdx = cfg.models.indexOf(m);
      if (realIdx !== -1) cfg.models.splice(realIdx, 1);
      repairModelReferences(cfg, new Set([m.id]));
      renderSettings(cfg);
      if (!el.discoverPanel.hidden) renderDiscoverPanel();
    });
    foot.append(delBtn);

    body.append(warnNote, grid, foot);
    row.append(body);
    el.modelsEditor.append(row);
  });

  if (hiddenModelCount > 0) {
    const note = document.createElement('p');
    note.className = 'hidden-summary-note';
    note.textContent = t('settings.enable_cli_hint');
    el.modelsEditor.append(note);
  }
}

function syncRawJson(): void {
  if (!currentConfig) return;
  const serialized = JSON.stringify(currentConfig, null, 2);
  lastSyncedRawJson = serialized;
  el.rawJsonTextarea.value = serialized;
  pendingRawAuditOnlyMerge = null;
}

function syncFormScalarsToConfig(): void {
  if (!currentConfig) return;
  const uiLocVal = el.cfgUiLocale.value;
  currentConfig.uiLocale = !uiLocVal || uiLocVal === 'auto' ? undefined : uiLocVal;
  currentConfig.maxWorkers = Math.max(1, Math.min(32, Number(el.cfgMaxWorkers.value) || 10));
  currentConfig.defaultSandbox =
    (el.cfgDefaultSandbox.value as 'read-only' | 'workspace-write' | 'danger-full-access') || 'workspace-write';
  if (el.cfgDefaultExec.value) currentConfig.defaultExecutionProfile = el.cfgDefaultExec.value;
  if (el.cfgDefaultAdvisor.value) currentConfig.defaultAdvisorProfile = el.cfgDefaultAdvisor.value;
  currentConfig.fallbackExecutionProfile = el.cfgFallbackExec.value || undefined;
  currentConfig.fallbackAdvisorProfile = el.cfgFallbackAdvisor.value || undefined;
  currentConfig.persistHistory = el.cfgPersistHistory.checked;
  currentConfig.persistThinking = el.cfgPersistThinking.checked;
  currentConfig.policy = {
    delegationMode: (el.polDelegationMode.value as DelegationMode) || 'on-demand',
    agyOrchestratorMode: (el.polAgyMode.value as AgyOrchestratorMode) || 'hybrid',
    advisorReviewMode: (el.polReviewMode.value as AdvisorReviewMode) || 'selective',
    collabMode: (el.polCollabMode.value as CollabMode) || 'on-demand',
    auditOnly: el.polAuditOnly.checked,
    requireAudit: el.polRequireAudit.checked,
    executionMaxRetries: Math.max(0, Math.min(3, Number(el.polExecRetries.value) || 0)),
    advisorMaxRetries: Math.max(0, Math.min(3, Number(el.polAdvisorRetries.value) || 0)),
    autoFallback: el.polAutoFallback.checked,
    enableParallel: el.polParallel.checked,
    skipFrontend: el.polSkipFrontend.checked,
    skipPureText: el.polSkipText.checked,
    skipTrivial: el.polSkipTrivial.checked,
    customNotes: el.polCustomNotes.value.trim() || undefined,
  };
  syncRawJson();
}

function renderLocaleSelect(cfg: UserConfig): void {
  el.cfgUiLocale.replaceChildren();
  const autoOpt = document.createElement('option');
  autoOpt.value = 'auto';
  autoOpt.textContent = t('settings.language_auto');
  el.cfgUiLocale.append(autoOpt);
  for (const loc of SUPPORTED_LOCALES) {
    const opt = document.createElement('option');
    opt.value = loc;
    opt.textContent = LOCALE_NATIVE_NAMES[loc];
    el.cfgUiLocale.append(opt);
  }
  const cur = cfg.uiLocale?.trim();
  el.cfgUiLocale.value =
    cur && SUPPORTED_LOCALES.includes(cur as SupportedLocale) ? cur : 'auto';
}

function renderSettings(cfg: UserConfig): void {
  settingsRendered = true;
  el.copyConfigPathBtn.textContent = currentConfigPath || 'config.json';
  renderLocaleSelect(cfg);
  el.cfgMaxWorkers.value = String(cfg.maxWorkers);
  el.cfgDefaultSandbox.value = cfg.defaultSandbox || 'workspace-write';
  el.cfgPersistHistory.checked = Boolean(cfg.persistHistory);
  el.cfgPersistThinking.checked = Boolean(cfg.persistThinking);
  const pol = cfg.policy || {
    delegationMode: 'on-demand',
    agyOrchestratorMode: 'hybrid',
    advisorReviewMode: 'selective',
    collabMode: 'on-demand',
    auditOnly: false,
    requireAudit: false,
    executionMaxRetries: 1,
    advisorMaxRetries: 1,
    autoFallback: false,
    skipFrontend: true,
    skipPureText: true,
    skipTrivial: true,
    enableParallel: true,
    customNotes: '',
  };
  cfg.policy = pol;
  el.polDelegationMode.value = pol.delegationMode || 'on-demand';
  el.polAgyMode.value = pol.agyOrchestratorMode || 'hybrid';
  el.polAuditOnly.checked = Boolean(pol.auditOnly);
  el.polRequireAudit.checked = Boolean(pol.requireAudit);
  el.polReviewMode.value = pol.advisorReviewMode;
  el.polCollabMode.value = pol.collabMode || 'on-demand';
  el.polExecRetries.value = String(pol.executionMaxRetries ?? 1);
  el.polAdvisorRetries.value = String(pol.advisorMaxRetries ?? 1);
  el.polAutoFallback.checked = Boolean(pol.autoFallback);
  el.polParallel.checked = Boolean(pol.enableParallel);
  el.polSkipFrontend.checked = Boolean(pol.skipFrontend);
  el.polSkipText.checked = Boolean(pol.skipPureText);
  el.polSkipTrivial.checked = Boolean(pol.skipTrivial);
  el.polCustomNotes.value = pol.customNotes || '';
  renderProfileSelects(cfg);
  renderHarnessPresetSelect(cfg);
  renderHarnessesEditor(cfg);
  renderModelsEditor(cfg);
  syncRawJson();
  renderAuditOnlyToggle();
}

function renderAuditOnlyToggle(): void {
  const active = persistedAuditOnly;
  el.auditOnlyToggleBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
  const titleKey = active ? 'topbar.audit_only_on_title' : 'topbar.audit_only_off_title';
  el.auditOnlyToggleBtn.title = t(titleKey);
  el.auditOnlyToggleBtn.setAttribute('data-i18n-title', titleKey);
}

function isSettingsFormDirty(): boolean {
  if (!settingsRendered || !currentConfig || !savedConfigSnapshotJson) return false;
  if (canonicalConfigJson(currentConfig) !== savedConfigSnapshotJson) return true;
  return Boolean(lastSyncedRawJson && el.rawJsonTextarea.value.trim() !== lastSyncedRawJson.trim());
}

async function toggleAuditOnlyQuick(): Promise<void> {
  if (el.auditOnlyToggleBtn.disabled) return;
  el.auditOnlyToggleBtn.disabled = true;
  try {
    const fresh = await callAppTool<{ config?: UserConfig; config_path?: string; revision?: string }>('app_get_config', {});
    if (!fresh?.config) return;
    const nextCfg = structuredClone(fresh.config);
    const nextValue = !(nextCfg.policy?.auditOnly === true);
    nextCfg.policy = {
      ...(nextCfg.policy ?? {
        delegationMode: 'on-demand',
        agyOrchestratorMode: 'hybrid',
        advisorReviewMode: 'selective',
        collabMode: 'on-demand',
        executionMaxRetries: 1,
        advisorMaxRetries: 1,
        autoFallback: false,
        skipFrontend: true,
        skipPureText: true,
        skipTrivial: true,
        enableParallel: true,
      }),
      auditOnly: nextValue,
    };
    const payload: Record<string, unknown> = { config: nextCfg };
    if (fresh.revision) payload.expected_revision = fresh.revision;
    const saved = await callAppTool<{ ok?: boolean; config?: UserConfig; config_path?: string; revision?: string }>('app_save_config', payload);
    if (saved?.ok && saved.config) {
      const confirmedAuditOnly = saved.config.policy?.auditOnly === true;
      persistedAuditOnly = confirmedAuditOnly;
      if (saved.config_path) currentConfigPath = saved.config_path;
      const dirty = isSettingsFormDirty();
      if (!dirty) {
        currentConfig = structuredClone(saved.config);
        if (saved.revision) currentConfigRevision = saved.revision;
        savedConfigSnapshotJson = canonicalConfigJson(saved.config);
        pendingRawAuditOnlyMerge = null;
        if (settingsRendered) renderSettings(currentConfig);
        else el.polAuditOnly.checked = confirmedAuditOnly;
      } else if (fresh.revision && fresh.revision === currentConfigRevision && saved.revision) {
        // Three-way merge: only our own auditOnly toggle changed on disk, so advance the
        // revision/snapshot without discarding the user's other unsaved Settings edits.
        currentConfigRevision = saved.revision;
        if (currentConfig) {
          currentConfig.policy = { ...(currentConfig.policy ?? saved.config.policy), auditOnly: confirmedAuditOnly };
        }
        el.polAuditOnly.checked = confirmedAuditOnly;
        try {
          const parsedSnap = JSON.parse(savedConfigSnapshotJson) as UserConfig;
          parsedSnap.policy = { ...(parsedSnap.policy ?? saved.config.policy), auditOnly: confirmedAuditOnly };
          savedConfigSnapshotJson = canonicalConfigJson(parsedSnap);
        } catch {
          savedConfigSnapshotJson = canonicalConfigJson(saved.config);
        }
        if (lastSyncedRawJson) {
          const rawDirty = el.rawJsonTextarea.value.trim() !== lastSyncedRawJson.trim();
          try {
            const parsedSynced = JSON.parse(lastSyncedRawJson) as UserConfig;
            parsedSynced.policy = { ...(parsedSynced.policy ?? saved.config.policy), auditOnly: confirmedAuditOnly };
            lastSyncedRawJson = JSON.stringify(parsedSynced, null, 2);
          } catch { /* keep lastSyncedRawJson as-is */ }
          if (!rawDirty) {
            el.rawJsonTextarea.value = lastSyncedRawJson;
            pendingRawAuditOnlyMerge = null;
          } else {
            try {
              const parsedUserRaw = JSON.parse(el.rawJsonTextarea.value) as UserConfig;
              if (parsedUserRaw && typeof parsedUserRaw === 'object' && !Array.isArray(parsedUserRaw)) {
                parsedUserRaw.policy = { ...(parsedUserRaw.policy ?? saved.config.policy), auditOnly: confirmedAuditOnly };
                el.rawJsonTextarea.value = JSON.stringify(parsedUserRaw, null, 2);
                pendingRawAuditOnlyMerge = null;
              } else {
                pendingRawAuditOnlyMerge = confirmedAuditOnly;
              }
            } catch {
              // Defer merging until raw JSON is fixed or Settings is saved.
              pendingRawAuditOnlyMerge = confirmedAuditOnly;
            }
          }
        } else {
          pendingRawAuditOnlyMerge = null;
        }
      }
      renderAuditOnlyToggle();
      const msg = t(nextValue ? 'status.audit_only_enabled' : 'status.audit_only_disabled');
      announce(msg);
      if (activeTab === 'settings') showBanner(msg, 'info');
    }
  } finally {
    el.auditOnlyToggleBtn.disabled = false;
  }
}

function refreshSettingsDetectionViews(cfg: UserConfig): void {
  const active = document.activeElement;
  const editingHarnesses = Boolean(
    active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT') &&
    el.harnessesEditor.contains(active),
  );
  const editingModels = Boolean(
    active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT') &&
    el.modelsEditor.contains(active),
  );
  const editingRawJson = active === el.rawJsonTextarea;
  renderProfileSelects(cfg);
  renderHarnessPresetSelect(cfg);
  if (!editingHarnesses) renderHarnessesEditor(cfg);
  if (!editingModels) renderModelsEditor(cfg);
  if (!editingRawJson) syncRawJson();
}

async function loadSettings(options: { force?: boolean } = {}): Promise<void> {
  // Render the saved config immediately; auto-probe ONLY enabled CLIs.
  // Scanning disabled CLIs or local model catalogs runs only on explicit user action.
  const force = options.force === true;
  const seq = ++settingsLoadSeq;
  const needConfig = !currentConfig || force;
  const needProbes = force || !probesLoaded;

  if (!needConfig && currentConfig && !settingsRendered) {
    renderSettings(currentConfig);
    if (!savedConfigSnapshotJson) {
      savedConfigSnapshotJson = canonicalConfigJson(currentConfig);
    }
  }

  const cfgP = needConfig
    ? callAppTool<{ config?: UserConfig; config_path?: string; config_error?: string | null; revision?: string }>('app_get_config', { prewarm: true })
    : Promise.resolve(null);
  const probeP = needProbes
    ? callAppTool<{ probes?: ProbeResult[] }>('app_probe_harnesses', force ? { force: true } : {})
    : Promise.resolve(null);

  const cfgDone = cfgP.then((cfg) => {
    if (seq !== settingsLoadSeq || !cfg?.config) return;
    currentConfig = structuredClone(cfg.config);
    persistedAuditOnly = currentConfig.policy?.auditOnly === true;
    currentConfigPath = cfg.config_path || '';
    if (cfg.revision) currentConfigRevision = cfg.revision;
    clearedEffortPickingModels.clear();
    renderSettings(currentConfig);
    applyEffectiveLocale();
    savedConfigSnapshotJson = canonicalConfigJson(currentConfig);
    pendingRawAuditOnlyMerge = null;
    disarmRefreshConfirm();
    if (cfg.config_error) {
      showBanner(
        t('settings.config_parse_warning', { error: cfg.config_error }),
        'error',
      );
    }
  });
  const applyDetectionUpdate = async () => {
    await Promise.allSettled([cfgDone]);
    if (seq === settingsLoadSeq && currentConfig) {
      if (!settingsRendered) renderSettings(currentConfig);
      else refreshSettingsDetectionViews(currentConfig);
    }
  };
  const probeDone = probeP.then(async (res) => {
    if (seq !== settingsLoadSeq || !res?.probes) return;
    probesById = new Map(res.probes.map((p) => [p.id, p]));
    probesLoaded = true;
    await applyDetectionUpdate();
  });

  await Promise.allSettled([cfgDone, probeDone]);
  if (seq === settingsLoadSeq && probesLoaded) {
    settingsMetaLoaded = true;
  }
}

async function runProbes(): Promise<void> {
  el.probeAllBtn.disabled = true;
  el.probeAllBtn.textContent = t('btn.probing');
  try {
    const data = await callAppTool<{ probes?: ProbeResult[] }>('app_probe_harnesses', {
      force: true,
      include_disabled: true,
    });
    if (data?.probes) {
      probesById = new Map(data.probes.map((p) => [p.id, p]));
      probesLoaded = true;
      if (currentConfig) renderSettings(currentConfig);
      if (!el.discoverPanel.hidden) renderDiscoverPanel();
      const okCount = data.probes.filter((p) => p.installed).length;
      showBanner(t('settings.probed_summary', { total: data.probes.length, installed: okCount }), 'info');
    }
  } finally {
    el.probeAllBtn.disabled = false;
    el.probeAllBtn.textContent = t('btn.probe_clis');
  }
}

function discoveredKey(m: DiscoveredModel): string {
  return `${m.harness}\0${m.model.toLowerCase()}`;
}

function findMatchingConfiguredProfiles(cfg: UserConfig | null, m: DiscoveredModel): ModelProfile[] {
  if (!cfg) return [];
  const target = m.model.toLowerCase();
  return cfg.models.filter(
    (existing) => existing.harness === m.harness && existing.model.toLowerCase() === target,
  );
}

function isModelAlreadyConfigured(cfg: UserConfig | null, m: DiscoveredModel): boolean {
  if (!cfg) return m.alreadyConfigured;
  return findMatchingConfiguredProfiles(cfg, m).length > 0;
}

function isDiscoveredHarnessVisible(harnessId: string): boolean {
  if (!currentConfig) return true;
  const h = currentConfig.harnesses[harnessId];
  return h ? Boolean(h.enabled) && isHarnessVisible(h) : false;
}

function visibleDiscoveredModels(): DiscoveredModel[] {
  return discoveredModels.filter((m) => isDiscoveredHarnessVisible(m.harness));
}

function filteredDiscoveredModels(): DiscoveredModel[] {
  return visibleDiscoveredModels().filter((m) => {
    if (discoverHarnessFilter !== 'all' && m.harness !== discoverHarnessFilter) return false;
    if (discoverSearchQuery) {
      const hay = `${m.label} ${m.model} ${m.harness} ${m.source}`.toLowerCase();
      if (!hay.includes(discoverSearchQuery)) return false;
    }
    return true;
  });
}

function updateDiscoverImportButton(): void {
  const addCount = selectedDiscoveredKeys.size;
  const removeCount = deselectedDiscoveredKeys.size;
  if (addCount > 0 && removeCount > 0) {
    el.discoverImportBtn.textContent = t('settings.apply_counts', { add: addCount, remove: removeCount });
  } else if (removeCount > 0) {
    el.discoverImportBtn.textContent = t('settings.remove_count', { count: removeCount });
  } else {
    el.discoverImportBtn.textContent = t('settings.import_count', { count: addCount });
  }
  el.discoverImportBtn.disabled = addCount === 0 && removeCount === 0;
}

function renderDiscoverPanel(): void {
  const allVisibleDiscovered = visibleDiscoveredModels();
  const withModels = discoveredHarnesses.filter(
    (h) => h.count > 0 && isDiscoveredHarnessVisible(h.harness),
  );
  if (discoverHarnessFilter !== 'all' && !withModels.some((h) => h.harness === discoverHarnessFilter)) {
    discoverHarnessFilter = 'all';
  }
  el.discoverSummary.textContent = t('settings.discovered_count', { count: allVisibleDiscovered.length });
  el.discoverSub.textContent =
    withModels.length > 0
      ? t('settings.select_to_import')
      : t('settings.no_discovered');

  const visibleKeySet = new Set(allVisibleDiscovered.map((m) => discoveredKey(m)));
  const configuredKeySet = new Set(
    allVisibleDiscovered
      .filter((m) => isModelAlreadyConfigured(currentConfig, m))
      .map((m) => discoveredKey(m)),
  );
  for (const key of [...selectedDiscoveredKeys]) {
    if (!visibleKeySet.has(key) || configuredKeySet.has(key)) selectedDiscoveredKeys.delete(key);
  }
  for (const key of [...deselectedDiscoveredKeys]) {
    if (!visibleKeySet.has(key) || !configuredKeySet.has(key)) deselectedDiscoveredKeys.delete(key);
  }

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
  el.discoverHarnessFilters.append(makePill('all', t('settings.discover_filter_all', { count: allVisibleDiscovered.length })));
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
    else deselectedDiscoveredKeys.delete(key);
    const pendingRemove = configured && deselectedDiscoveredKeys.has(key);

    const li = document.createElement('li');
    const row = document.createElement('label');
    row.className = 'discover-row';
    row.dataset.configured = String(configured);
    row.dataset.pendingRemove = String(pendingRemove);

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = configured ? !pendingRemove : selectedDiscoveredKeys.has(key);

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

    let stateBadge: HTMLSpanElement | null = null;
    if (configured) {
      stateBadge = document.createElement('span');
      stateBadge.className = 'status-badge';
      stateBadge.dataset.status = pendingRemove ? 'missing' : 'installed';
      stateBadge.textContent = pendingRemove ? t('settings.discover_will_remove') : t('settings.discover_added');
      top.append(stateBadge);
    }

    cb.addEventListener('change', () => {
      if (configured) {
        if (cb.checked) deselectedDiscoveredKeys.delete(key);
        else deselectedDiscoveredKeys.add(key);
        const willRemove = deselectedDiscoveredKeys.has(key);
        row.dataset.pendingRemove = String(willRemove);
        if (stateBadge) {
          stateBadge.dataset.status = willRemove ? 'missing' : 'installed';
          stateBadge.textContent = willRemove ? t('settings.discover_will_remove') : t('settings.discover_added');
        }
      } else {
        if (cb.checked) selectedDiscoveredKeys.add(key);
        else selectedDiscoveredKeys.delete(key);
      }
      updateDiscoverImportButton();
    });

    const slug = document.createElement('div');
    slug.className = 'discover-row-slug mono';
    slug.textContent = m.model;

    const meta = document.createElement('div');
    meta.className = 'discover-row-meta';
    if (m.supportedEfforts.length > 0) {
      const eff = document.createElement('span');
      const effortsText = m.supportedEfforts.map((e) => formatEffortLabel(e)).join(', ');
      eff.textContent = m.defaultEffort
        ? t('settings.discover_efforts_default', {
            efforts: effortsText,
            default: formatEffortLabel(m.defaultEffort),
          })
        : t('settings.discover_efforts', { efforts: effortsText });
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
  const enabledHarnessIds = currentConfig
    ? Object.values(currentConfig.harnesses)
        .filter((h) => h.enabled && isHarnessVisible(h))
        .map((h) => h.id)
    : [];
  if (currentConfig && enabledHarnessIds.length === 0) {
    discoveredModels = [];
    discoveredHarnesses = [];
    selectedDiscoveredKeys.clear();
    deselectedDiscoveredKeys.clear();
    el.discoverPanel.hidden = false;
    renderDiscoverPanel();
    showBanner(t('settings.no_enabled_clis'), 'info');
    return;
  }
  el.discoverModelsBtn.disabled = true;
  el.discoverModelsBtnInline.disabled = true;
  el.discoverModelsBtn.textContent = t('btn.discovering');
  el.discoverModelsBtnInline.textContent = t('btn.discovering');
  try {
    const args: Record<string, unknown> = { force: true };
    if (enabledHarnessIds.length > 0) args.harness_ids = enabledHarnessIds;
    if (currentConfig) {
      args.draft_harnesses = currentConfig.harnesses;
    }
    const data = await callAppTool<ModelDiscoveryResult>('app_discover_models', args);
    if (data && Array.isArray(data.models)) {
      discoveredModels = data.models;
      discoveredHarnesses = Array.isArray(data.harnesses) ? data.harnesses : [];
      discoveryLoaded = true;
      discoverHarnessFilter = 'all';
      discoverSearchQuery = '';
      el.discoverSearch.value = '';
      selectedDiscoveredKeys.clear();
      deselectedDiscoveredKeys.clear();
      el.discoverPanel.hidden = false;
      if (currentConfig) renderSettings(currentConfig);
      renderDiscoverPanel();
      el.discoverPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      const visibleDisc = visibleDiscoveredModels();
      const newCount = visibleDisc.filter((m) => !isModelAlreadyConfigured(currentConfig, m)).length;
      const missingCount = currentConfig
        ? currentConfig.models.filter(
            (m) =>
              isModelVisible(currentConfig!, m) &&
              Boolean(currentConfig!.harnesses[m.harness]?.enabled) &&
              isModelMissingFromLocalCatalog(m),
          ).length
        : 0;
      showBanner(
        missingCount > 0
          ? t('settings.discovered_banner_missing', {
              total: visibleDisc.length,
              newCount,
              missing: missingCount,
            })
          : t('settings.discovered_banner', { total: visibleDisc.length, newCount }),
        'info',
      );
    }
  } finally {
    el.discoverModelsBtn.disabled = false;
    el.discoverModelsBtnInline.disabled = false;
    el.discoverModelsBtn.textContent = t('btn.discover');
    el.discoverModelsBtnInline.textContent = t('btn.discover');
  }
}

function importSelectedDiscoveredModels(): void {
  if (!currentConfig || (selectedDiscoveredKeys.size === 0 && deselectedDiscoveredKeys.size === 0)) return;
  let imported = 0;
  let removed = 0;
  const disabledHarnesses = new Set<string>();
  const visible = visibleDiscoveredModels();

  const profilesToRemove = new Set<ModelProfile>();
  for (const m of visible) {
    const key = discoveredKey(m);
    if (!deselectedDiscoveredKeys.has(key)) continue;
    for (const matched of findMatchingConfiguredProfiles(currentConfig, m)) {
      profilesToRemove.add(matched);
    }
  }

  const additionsCount = visible.filter(
    (m) => selectedDiscoveredKeys.has(discoveredKey(m)) && !isModelAlreadyConfigured(currentConfig, m),
  ).length;
  if (profilesToRemove.size > 0 && currentConfig.models.length - profilesToRemove.size + additionsCount <= 0) {
    showBanner(t('settings.cannot_remove_all_profiles'), 'error');
    return;
  }

  const removedIds = new Set<string>();
  if (profilesToRemove.size > 0) {
    currentConfig.models = currentConfig.models.filter((existing) => {
      if (profilesToRemove.has(existing)) {
        openModelIds.delete(existing.id);
        removedIds.add(existing.id);
        removed += 1;
        return false;
      }
      return true;
    });
  }

  for (const m of visible) {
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
      userAdded: true,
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

  if (removedIds.size > 0) {
    repairModelReferences(currentConfig, removedIds);
  }

  selectedDiscoveredKeys.clear();
  deselectedDiscoveredKeys.clear();
  if (imported > 0 || removed > 0) {
    renderSettings(currentConfig);
    renderDiscoverPanel();
    const hasDisabled = disabledHarnesses.size > 0;
    const harnessesText = [...disabledHarnesses].join(', ');
    let msg: string;
    if (imported > 0 && removed > 0) {
      msg = hasDisabled
        ? t('settings.discover_applied_enable', { imported, removed, harnesses: harnessesText })
        : t('settings.discover_applied_save', { imported, removed });
    } else if (imported > 0) {
      msg = hasDisabled
        ? t('settings.discover_imported_enable', { count: imported, harnesses: harnessesText })
        : t('settings.discover_imported_save', { count: imported });
    } else {
      msg = t('settings.discover_removed_save', { count: removed });
    }
    showBanner(msg, 'success');
  }
}

async function saveConfig(cfg: UserConfig, options: { force?: boolean } = {}): Promise<void> {
  el.saveConfigBtn.disabled = true;
  try {
    const payload: Record<string, unknown> = { config: cfg };
    if (currentConfigRevision && !options.force) {
      payload.expected_revision = currentConfigRevision;
    }
    if (options.force) payload.force = true;
    const saved = await callAppTool<{ ok?: boolean; config?: UserConfig; config_path?: string; revision?: string }>('app_save_config', payload);
    if (saved?.ok && saved.config) {
      currentConfig = structuredClone(saved.config);
      persistedAuditOnly = currentConfig.policy?.auditOnly === true;
      currentConfigPath = saved.config_path || currentConfigPath;
      if (saved.revision) currentConfigRevision = saved.revision;
      clearedEffortPickingModels.clear();
      renderSettings(currentConfig);
      applyEffectiveLocale();
      savedConfigSnapshotJson = canonicalConfigJson(currentConfig);
      pendingRawAuditOnlyMerge = null;
      disarmRefreshConfirm();
      if (!el.discoverPanel.hidden) renderDiscoverPanel();
      showBanner(t('settings.saved'), 'success');
    } else {
      el.polAuditOnly.checked = persistedAuditOnly;
      if (currentConfig?.policy) currentConfig.policy.auditOnly = persistedAuditOnly;
      renderAuditOnlyToggle();
    }
  } finally {
    el.saveConfigBtn.disabled = false;
  }
}

/* ==================== Usage Analytics View ==================== */

function openWorkerFromUsage(jobId: string): void {
  if (!jobId) return;
  switchTab('workers');
  void selectJob(jobId);
}

function makeUsageRunRow(run: UsageWorkerRun, bordered: boolean): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = bordered ? 'usage-run-btn usage-run-btn-bordered' : 'usage-run-btn';
  btn.addEventListener('click', () => openWorkerFromUsage(run.job_id));

  const left = document.createElement('div');
  left.className = 'usage-run-left';

  const dot = document.createElement('span');
  dot.className = 'usage-status-dot';
  dot.dataset.status = run.status || 'done';
  dot.setAttribute('aria-hidden', 'true');

  const name = document.createElement('span');
  name.className = 'usage-run-name';
  name.textContent = run.agent_name || run.label || run.job_id.slice(0, 8);

  left.append(dot, name);

  if (run.role === 'advisor') {
    const rolePill = document.createElement('span');
    rolePill.className = 'usage-pill usage-pill-advisor';
    rolePill.textContent = t('rail.role_advisor');
    left.append(rolePill);
  }

  const modelSpan = document.createElement('span');
  modelSpan.className = 'usage-run-model mono';
  modelSpan.textContent = run.model || run.harness_id;
  left.append(modelSpan);

  const right = document.createElement('div');
  right.className = 'usage-metrics-inline mono';

  const totalTok =
    typeof run.total_tokens === 'number' && Number.isFinite(run.total_tokens)
      ? Math.max(0, run.total_tokens)
      : computeDisplayTotalTokens(run.usage, run.backend);
  if (totalTok > 0) {
    const tokEl = document.createElement('span');
    tokEl.className = 'usage-metric-strong';
    tokEl.textContent = t('usage.tok_short', { n: formatCompactNumber(totalTok) });
    right.append(tokEl);
  }

  if (typeof run.cache_hit_pct === 'number' && Number.isFinite(run.cache_hit_pct)) {
    const cacheEl = document.createElement('span');
    cacheEl.className = 'usage-pill usage-pill-cache';
    cacheEl.textContent = t('usage.cache_pct', { pct: run.cache_hit_pct.toFixed(0) });
    right.append(cacheEl);
  }

  const ttft = formatTtft(run.ttft_ms);
  if (ttft) {
    const ttftEl = document.createElement('span');
    ttftEl.textContent = `TTFT ${ttft}`;
    right.append(ttftEl);
  }

  const tps = formatTps(run.output_tps);
  if (tps) {
    const tpsEl = document.createElement('span');
    tpsEl.textContent = tps;
    right.append(tpsEl);
  }

  const durEl = document.createElement('span');
  durEl.textContent = formatShortDuration(run.elapsed_seconds);
  right.append(durEl);

  if (bordered && run.started_at_ms) {
    const relEl = document.createElement('span');
    relEl.textContent = formatRelativeTime(run.started_at_ms);
    right.append(relEl);
  }

  btn.append(left, right);
  return btn;
}

function renderUsageAnalytics(data: UsageAnalyticsResponse): void {
  lastUsageAnalytics = data;
  for (const btn of el.usageRangeBtns) {
    btn.setAttribute('aria-pressed', String(btn.dataset.range === usageRange));
  }

  const tot = data.totals;
  const hasRuns = tot.job_count > 0;

  // KPI Strip
  el.usageKpiTokens.textContent = hasRuns ? formatCompactNumber(tot.total_tokens) : '—';
  const uncachedIn = tot.uncached_input_tokens ?? tot.input_tokens;
  el.usageKpiTokensSub.textContent = hasRuns
    ? `${t('usage.new_in', { n: formatCompactNumber(uncachedIn) })} · ${t('usage.out_tok', { n: formatCompactNumber(tot.output_tokens) })} · ${tot.job_count === 1 ? t('usage.run_singular') : t('usage.runs_pill', { count: tot.job_count })}`
    : t('usage.no_runs');

  el.usageKpiCache.textContent =
    typeof tot.cache_hit_pct === 'number' ? `${tot.cache_hit_pct.toFixed(1)}%` : '—';
  el.usageKpiCacheSub.textContent =
    tot.cache_read_tokens > 0
      ? t('usage.cached_tok', { n: formatCompactNumber(tot.cache_read_tokens) })
      : t('usage.no_cache');

  el.usageKpiTps.textContent =
    typeof tot.avg_tps === 'number' ? `${tot.avg_tps.toFixed(1)} tok/s` : '—';
  el.usageKpiTpsSub.textContent =
    tot.tps_sample_count > 0
      ? t('usage.runs_measured', { count: tot.tps_sample_count })
      : t('usage.no_speed');

  const avgTtftStr = formatTtft(tot.avg_ttft_ms);
  const medTtftStr = formatTtft(tot.median_ttft_ms);
  el.usageKpiTtft.textContent = avgTtftStr || '—';
  el.usageKpiTtftSub.textContent = medTtftStr
    ? t('usage.median_ttft', { ttft: medTtftStr, count: tot.ttft_sample_count })
    : t('usage.no_ttft');

  el.usageEmpty.hidden = hasRuns;
  el.usageContent.hidden = !hasRuns;
  if (!hasRuns) return;

  // By Model
  el.usageModelsSummary.textContent = t('usage.models_summary', {
    count: data.by_model.length,
    duration: formatShortDuration(tot.total_elapsed_seconds),
  });
  el.usageModelsList.replaceChildren();
  const maxModelTokens = Math.max(1, ...data.by_model.map((m) => m.total_tokens || 0));
  for (const m of data.by_model) {
    const row = document.createElement('div');
    row.className = 'usage-model-row';

    const top = document.createElement('div');
    top.className = 'usage-row-main';

    const title = document.createElement('div');
    title.className = 'usage-row-title';
    const titleText = document.createElement('span');
    titleText.className = 'usage-row-title-text mono';
    titleText.textContent = m.model || m.harness_id;
    const harnessPill = document.createElement('span');
    harnessPill.className = 'usage-pill';
    harnessPill.textContent = m.harness_id || m.backend;
    const runPill = document.createElement('span');
    runPill.className = 'usage-pill';
    runPill.textContent = m.job_count === 1 ? t('usage.run_singular') : t('usage.runs_pill', { count: m.job_count });
    title.append(titleText, harnessPill, runPill);

    const metrics = document.createElement('div');
    metrics.className = 'usage-metrics-inline mono';
    const tokStrong = document.createElement('span');
    tokStrong.className = 'usage-metric-strong';
    tokStrong.textContent = t('usage.tok_short', { n: formatCompactNumber(m.total_tokens) });
    metrics.append(tokStrong);
    if (typeof m.cache_hit_pct === 'number') {
      const cPill = document.createElement('span');
      cPill.className = 'usage-pill usage-pill-cache';
      cPill.textContent = t('usage.cache_pct', { pct: m.cache_hit_pct.toFixed(1) });
      metrics.append(cPill);
    }
    const mTtft = formatTtft(m.avg_ttft_ms);
    if (mTtft) {
      const elTtft = document.createElement('span');
      elTtft.textContent = `TTFT ${mTtft}`;
      metrics.append(elTtft);
    }
    const mTps = formatTps(m.avg_tps);
    if (mTps) {
      const elTps = document.createElement('span');
      elTps.textContent = mTps;
      metrics.append(elTps);
    }

    top.append(title, metrics);

    const barTrack = document.createElement('div');
    barTrack.className = 'usage-bar-track';
    const barFill = document.createElement('div');
    barFill.className = 'usage-bar-fill';
    const pct = m.total_tokens > 0 ? Math.max(3, Math.round((m.total_tokens / maxModelTokens) * 100)) : 0;
    barFill.style.width = `${pct}%`;
    barTrack.append(barFill);

    const sub = document.createElement('div');
    sub.className = 'usage-row-sub mono';
    const modelUncached = m.uncached_input_tokens ?? m.input_tokens;
    const subParts = [
      t('usage.new_in', { n: formatCompactNumber(modelUncached) }),
      m.cache_read_tokens > 0 ? t('usage.cache_tok', { n: formatCompactNumber(m.cache_read_tokens) }) : null,
      t('usage.out_tok', { n: formatCompactNumber(m.output_tokens) }),
      m.reasoning_tokens > 0 ? t('usage.reasoning_tok', { n: formatCompactNumber(m.reasoning_tokens) }) : null,
      formatShortDuration(m.total_elapsed_seconds),
    ].filter(Boolean);
    sub.textContent = subParts.join(' · ');

    row.append(top, barTrack, sub);
    el.usageModelsList.append(row);
  }

  // By Main Conversation
  el.usageConvsSummary.textContent = t('usage.convs_summary', { count: data.by_conversation.length });
  el.usageConvsList.replaceChildren();
  data.by_conversation.forEach((conv, idx) => {
    const details = document.createElement('details');
    details.className = 'usage-conv-details';
    if (!usageConvDefaultOpened && idx === 0) {
      usageConvDefaultOpened = true;
      openUsageConvKeys.add(conv.group_key);
    }
    details.open = openUsageConvKeys.has(conv.group_key);
    details.addEventListener('toggle', () => {
      if (details.open) openUsageConvKeys.add(conv.group_key);
      else openUsageConvKeys.delete(conv.group_key);
    });

    const summary = document.createElement('summary');
    summary.className = 'usage-conv-summary';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'usage-row-title';
    const chevron = document.createElement('span');
    chevron.className = 'usage-conv-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.textContent = '›';
    const convName = document.createElement('span');
    convName.className = 'usage-row-title-text';
    if (conv.conversation_title) {
      convName.textContent = conv.conversation_title;
    } else if (conv.conversation_id) {
      convName.textContent = t('rail.conversation_fallback', { id: conv.conversation_id.slice(0, 8) });
    } else if (conv.workdir) {
      const base = conv.workdir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || conv.workdir;
      convName.textContent = t('usage.unlinked_suffix', { name: base });
    } else {
      convName.textContent = t('usage.unlinked_sessions');
    }
    titleWrap.append(chevron, convName);

    if (conv.exec_count > 0) {
      const ep = document.createElement('span');
      ep.className = 'usage-pill';
      ep.textContent = t('usage.exec_count', { count: conv.exec_count });
      titleWrap.append(ep);
    }
    if (conv.advisor_count > 0) {
      const ap = document.createElement('span');
      ap.className = 'usage-pill usage-pill-advisor';
      ap.textContent = t('usage.advisor_count', { count: conv.advisor_count });
      titleWrap.append(ap);
    }

    const metrics = document.createElement('div');
    metrics.className = 'usage-metrics-inline mono';
    const tokEl = document.createElement('span');
    tokEl.className = 'usage-metric-strong';
    tokEl.textContent = t('usage.tok_short', { n: formatCompactNumber(conv.total_tokens) });
    metrics.append(tokEl);
    if (typeof conv.cache_hit_pct === 'number') {
      const cp = document.createElement('span');
      cp.className = 'usage-pill usage-pill-cache';
      cp.textContent = t('usage.cache_pct', { pct: conv.cache_hit_pct.toFixed(0) });
      metrics.append(cp);
    }
    const cTps = formatTps(conv.avg_tps);
    if (cTps) {
      const tpsEl = document.createElement('span');
      tpsEl.textContent = cTps;
      metrics.append(tpsEl);
    }
    const durEl = document.createElement('span');
    durEl.textContent = formatShortDuration(conv.total_elapsed_seconds);
    metrics.append(durEl);

    summary.append(titleWrap, metrics);

    const workersWrap = document.createElement('div');
    workersWrap.className = 'usage-conv-workers';
    for (const w of conv.workers) {
      workersWrap.append(makeUsageRunRow(w, false));
    }

    details.append(summary, workersWrap);
    el.usageConvsList.append(details);
  });

  // Recent Runs
  el.usageRunsSummary.textContent = t('usage.latest_runs', { count: data.recent_runs.length });
  el.usageRunsList.replaceChildren();
  for (const run of data.recent_runs) {
    el.usageRunsList.append(makeUsageRunRow(run, true));
  }
}

async function loadUsageAnalytics(force = false): Promise<void> {
  if (usageLoadInFlight && !force) return;
  usageLoadInFlight = true;
  const seq = ++usageLoadSeq;
  try {
    const data = await callAppTool<UsageAnalyticsResponse>('app_usage_analytics', {
      range: usageRange,
    });
    if (seq !== usageLoadSeq) return;
    if (!data || !data.totals) {
      lastUsageAnalytics = null;
      el.usageKpiTokens.textContent = '—';
      el.usageKpiTokensSub.textContent = t('usage.load_failed');
      el.usageKpiCache.textContent = '—';
      el.usageKpiCacheSub.textContent = '—';
      el.usageKpiTps.textContent = '—';
      el.usageKpiTpsSub.textContent = '—';
      el.usageKpiTtft.textContent = '—';
      el.usageKpiTtftSub.textContent = '—';
      el.usageContent.hidden = true;
      el.usageEmpty.hidden = false;
      return;
    }
    renderUsageAnalytics(data);
  } finally {
    if (seq === usageLoadSeq) usageLoadInFlight = false;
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
    disarmRefreshConfirm();
    disarmResetConfirm();
    disarmAllInlineConfirms();
  }
});

el.tabWorkers.addEventListener('click', () => switchTab('workers'));
el.tabCollab.addEventListener('click', () => switchTab('collab'));
el.tabUsage.addEventListener('click', () => switchTab('usage'));
el.tabSettings.addEventListener('click', () => switchTab('settings'));

const tabOrder: MainTab[] = ['workers', 'collab', 'usage', 'settings'];
const tabButtons: Record<MainTab, HTMLButtonElement> = {
  workers: el.tabWorkers,
  collab: el.tabCollab,
  usage: el.tabUsage,
  settings: el.tabSettings,
};

for (const tab of [el.tabWorkers, el.tabCollab, el.tabUsage, el.tabSettings]) {
  tab.addEventListener('keydown', (e) => {
    const idx = tabOrder.indexOf(activeTab);
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabOrder.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabOrder.length) % tabOrder.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabOrder.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      const next = tabOrder[nextIdx];
      switchTab(next);
      tabButtons[next].focus();
    }
  });
}

el.collabGroupIdBtn.addEventListener('click', () => {
  if (selectedCollabGroupId) {
    void copyText(selectedCollabGroupId, el.collabGroupIdBtn, t('collab.copy_group_id'));
  }
});

el.collabCloseGroupBtn.addEventListener('click', async () => {
  const groupId = selectedCollabGroupId;
  if (!groupId || !selectedCollabGroup || selectedCollabGroup.status !== 'active') return;
  const confirmed = confirmInlineAction(el.collabCloseGroupBtn, {
    confirmLabel: t('collab.confirm_close_group'),
    hint: t('collab.confirm_close_hint'),
  });
  if (!confirmed) return;
  const res = await callAppTool<{ ok?: boolean; group?: CollabGroupView }>('app_close_collab_group', {
    group_id: groupId,
  });
  if (res?.ok) {
    showCollabFeedback(t('collab.group_closed_toast'), 'success');
    await loadCollabGroups(true);
  }
});

el.collabComposerForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const groupId = selectedCollabGroupId;
  if (!groupId || collabLoadedGroupId !== groupId || !selectedCollabGroup || selectedCollabGroup.status !== 'active') return;
  const body = el.collabBodyInput.value.trim();
  if (!body) {
    showCollabFeedback(t('composer.enter_message'), 'error');
    return;
  }
  const to = el.collabToSelect.value || 'all';
  const kind = el.collabKindSelect.value || 'note';
  const subject = el.collabSubjectInput.value.trim() || undefined;
  saveCurrentCollabDraft(groupId);
  const submittedVersion = collabDraftsByGroup.get(groupId)?.version ?? -1;
  collabSubmittingGroups.add(groupId);
  setCollabComposerEnabled(false);
  try {
    const res = await callAppTool<{ ok?: boolean }>('app_collab_post', {
      group_id: groupId,
      to,
      kind,
      subject,
      body,
    });
    if (res?.ok) {
      const currentDraft = collabDraftsByGroup.get(groupId);
      if (!currentDraft || currentDraft.version === submittedVersion) {
        collabDraftsByGroup.delete(groupId);
        if (selectedCollabGroupId === groupId && collabLoadedGroupId === groupId) {
          el.collabBodyInput.value = '';
          el.collabSubjectInput.value = '';
        }
      }
      showCollabFeedback(t('collab.message_sent'), 'success');
      if (selectedCollabGroupId === groupId) await loadSelectedCollabGroup();
    }
  } finally {
    collabSubmittingGroups.delete(groupId);
    if (selectedCollabGroupId === groupId) {
      renderCollabDetail();
    }
  }
});

for (const draftEl of [el.collabToSelect, el.collabKindSelect, el.collabSubjectInput, el.collabBodyInput]) {
  draftEl.addEventListener(draftEl.tagName === 'SELECT' ? 'change' : 'input', () => {
    saveCurrentCollabDraft(selectedCollabGroupId);
  });
}

for (const btn of el.usageRangeBtns) {
  btn.addEventListener('click', () => {
    const nextRange = btn.dataset.range as UsageRange | undefined;
    if (!nextRange || nextRange === usageRange) return;
    usageRange = nextRange;
    for (const b of el.usageRangeBtns) {
      b.setAttribute('aria-pressed', String(b.dataset.range === usageRange));
    }
    void loadUsageAnalytics();
  });
}

el.jobSearch.addEventListener('input', () => {
  searchQuery = el.jobSearch.value.trim().toLowerCase();
  renderJobList();
});

const userBubbleEl = el.promptBubble.querySelector('.user-bubble') as HTMLElement | null;

function togglePromptExpanded(): void {
  if (!userBubbleEl || userBubbleEl.getAttribute('data-expandable') !== 'true') return;
  promptExpanded = !promptExpanded;
  el.detailPromptText.classList.toggle('clamped', !promptExpanded);
  el.detailPromptText.classList.toggle('expanded', promptExpanded);
  userBubbleEl.setAttribute('aria-expanded', String(promptExpanded));
}

if (userBubbleEl) {
  userBubbleEl.addEventListener('click', (e) => {
    const sel = window.getSelection()?.toString();
    if (sel && sel.length > 0) return;
    if ((e.target as HTMLElement | null)?.closest('.bubble-files')) return;
    togglePromptExpanded();
  });
  userBubbleEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      togglePromptExpanded();
    }
  });
}

el.copyPromptBtn.addEventListener('click', () => {
  if (currentCleanPrompt) void copyText(currentCleanPrompt, el.copyPromptBtn, t('copy.prompt'));
});

el.jobListScroll.addEventListener('scroll', () => {
  updateFadeMasks(el.jobListScroll);
});

if (typeof ResizeObserver === 'function') {
  const scrollMaskRo = new ResizeObserver(() => {
    updateFadeMasks(el.jobListScroll);
    syncScrollButtons();
  });
  scrollMaskRo.observe(el.jobListScroll);
  scrollMaskRo.observe(el.timelinePane);
}

el.timelinePane.addEventListener('scroll', () => {
  const top = el.timelinePane.scrollTop;
  const delta = top - lastTimelineScrollTop;
  lastTimelineScrollTop = top;
  const dir = delta < -2 ? 'up' : delta > 2 ? 'down' : undefined;
  syncScrollButtons(dir);
  if (top <= 140 && dir === 'up' && hasMoreEarlierEvents && !loadingEarlierEvents) {
    void loadEarlierEvents();
  }
});

el.loadEarlierBtn.addEventListener('click', () => {
  void loadEarlierEvents();
});

el.jumpTopBtn.addEventListener('click', () => {
  scrollToTop(true);
  if (hasMoreEarlierEvents && !loadingEarlierEvents) {
    void loadEarlierEvents();
  }
});
el.jumpBottomBtn.addEventListener('click', () => scrollToBottom(true));
function disarmRefreshConfirm(): void {
  refreshConfirmArmed = false;
  if (refreshConfirmTimer !== null) {
    window.clearTimeout(refreshConfirmTimer);
    refreshConfirmTimer = null;
  }
  el.refreshBtn.textContent = t('btn.refresh');
  el.refreshBtn.title = t('btn.refresh');
  el.refreshBtn.classList.remove('danger-btn');
}

function canonicalConfigJson(value: unknown): string {
  const sortDeep = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(sortDeep);
    if (node && typeof node === 'object') {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(node as Record<string, unknown>).sort()) {
        const val = (node as Record<string, unknown>)[key];
        if (val !== undefined) sorted[key] = sortDeep(val);
      }
      return sorted;
    }
    return node;
  };
  return JSON.stringify(sortDeep(value));
}

function hasUnsavedSettingsChanges(): boolean {
  if (!currentConfig || !savedConfigSnapshotJson) return false;
  if (settingsRendered && el.rawJsonTextarea.value !== lastSyncedRawJson) {
    try {
      const parsed = JSON.parse(el.rawJsonTextarea.value);
      if (canonicalConfigJson(parsed) !== savedConfigSnapshotJson) return true;
    } catch {
      return true;
    }
  }
  return canonicalConfigJson(currentConfig) !== savedConfigSnapshotJson;
}

el.refreshBtn.addEventListener('click', () => {
  if (activeTab === 'settings') {
    if (hasUnsavedSettingsChanges() && !refreshConfirmArmed) {
      refreshConfirmArmed = true;
      el.refreshBtn.textContent = t('confirm.discard_refresh');
      el.refreshBtn.title = t('confirm.discard_refresh_title');
      el.refreshBtn.classList.add('danger-btn');
      showBanner(t('confirm.discard_refresh_banner'), 'info');
      refreshConfirmTimer = window.setTimeout(() => {
        disarmRefreshConfirm();
      }, 4000);
      return;
    }
    disarmRefreshConfirm();
    void loadSettings({ force: true });
  } else if (activeTab === 'usage') {
    void loadUsageAnalytics();
  } else {
    void refreshAll();
  }
});

type BulkCleanupScope = 'all' | 'conversation' | 'older_than';

interface BulkCleanupPreview {
  sessionCount: number;
  cliSessionCount: number;
  jobCount: number;
  skippedActiveCount: number;
  byBackend: Map<string, number>;
}

function normalizeWorkdirKey(workdir?: string | null): string {
  if (!workdir) return '';
  let norm = workdir.trim().replace(/\\/g, '/');
  while (norm.length > 1 && norm.endsWith('/') && !/^[A-Za-z]:\/$/.test(norm)) {
    norm = norm.slice(0, -1);
  }
  return /^[A-Za-z]:\//.test(norm) || norm.startsWith('//') ? norm.toLowerCase() : norm;
}

function conversationGroupKeyForJob(job: JobSummary): string {
  const convId = job.conversation_id?.trim();
  if (convId) return `conv:${convId}`;
  const ws = normalizeWorkdirKey(job.workdir);
  if (ws) return `ws:${ws}`;
  return 'unlinked';
}

function previewBulkCleanup(
  allJobs: JobSummary[],
  opts: { scope: BulkCleanupScope; groupKey?: string; olderThanDays?: number },
): BulkCleanupPreview {
  const activeSessionIds = new Set<string>();
  const sessionLatestMs = new Map<string, number>();

  for (const job of allJobs) {
    const active = job.status === 'running' || job.status === 'queued';
    if (active && job.session_id) {
      activeSessionIds.add(job.session_id);
    }
    if (job.session_id) {
      const ts = job.finished_at_ms ?? job.started_at_ms;
      const prev = sessionLatestMs.get(job.session_id) ?? 0;
      if (ts > prev) sessionLatestMs.set(job.session_id, ts);
    }
  }

  const days = Math.max(1, Math.floor(opts.olderThanDays ?? 7));
  const cutoffMs = Date.now() - days * 86_400_000;

  const matchedSessionKeys = new Set<string>();
  const cliSessionKeys = new Set<string>();
  const skippedActiveKeys = new Set<string>();
  const byBackend = new Map<string, number>();
  const totalJobsBySession = new Map<string, number>();
  const matchedJobsBySession = new Map<string, number>();
  for (const job of allJobs) {
    if (job.session_id) {
      totalJobsBySession.set(job.session_id, (totalJobsBySession.get(job.session_id) ?? 0) + 1);
    }
  }
  let jobCount = 0;

  for (const job of allJobs) {
    if (opts.scope === 'conversation') {
      if (!opts.groupKey || conversationGroupKeyForJob(job) !== opts.groupKey) continue;
    }

    const active = job.status === 'running' || job.status === 'queued';
    const sessionKey = job.session_id ? `s:${job.session_id}` : `j:${job.job_id}`;
    if (active || (job.session_id && activeSessionIds.has(job.session_id))) {
      skippedActiveKeys.add(sessionKey);
      continue;
    }

    if (opts.scope === 'older_than') {
      const latestMs = job.session_id
        ? (sessionLatestMs.get(job.session_id) ?? (job.finished_at_ms ?? job.started_at_ms))
        : (job.finished_at_ms ?? job.started_at_ms);
      if (latestMs > cutoffMs) continue;
    }

    jobCount += 1;
    if (job.session_id) {
      matchedJobsBySession.set(job.session_id, (matchedJobsBySession.get(job.session_id) ?? 0) + 1);
    }
    if (!matchedSessionKeys.has(sessionKey)) {
      matchedSessionKeys.add(sessionKey);
      const label = backendLabel(job.backend);
      byBackend.set(label, (byBackend.get(label) ?? 0) + 1);
    }
  }

  for (const [sid, matchedCount] of matchedJobsBySession) {
    if (matchedCount === (totalJobsBySession.get(sid) ?? 0)) {
      cliSessionKeys.add(`s:${sid}`);
    }
  }

  return {
    sessionCount: matchedSessionKeys.size,
    cliSessionCount: cliSessionKeys.size,
    jobCount,
    skippedActiveCount: skippedActiveKeys.size,
    byBackend,
  };
}

function selectedCleanupScope(): BulkCleanupScope {
  if (el.cleanupScopeConv.checked) return 'conversation';
  if (el.cleanupScopeAge.checked) return 'older_than';
  return 'all';
}

function selectedCleanupDays(): number {
  const raw = Number.parseInt(el.cleanupDaysInput.value, 10);
  if (!Number.isFinite(raw) || raw < 1) return 1;
  return Math.min(3650, raw);
}

function syncCleanupDayPresetPills(): void {
  const days = selectedCleanupDays();
  el.cleanupDayPresets.querySelectorAll<HTMLButtonElement>('.cleanup-day-pill').forEach((btn) => {
    const val = Number.parseInt(btn.dataset.days || '', 10);
    if (Number.isFinite(val)) {
      btn.textContent = t('cleanup.days_preset', { days: val });
      btn.setAttribute('aria-pressed', String(val === days));
    }
  });
}

function populateCleanupConversationOptions(preferredGroupKey?: string): void {
  const groups = groupByMainConversation(jobs);
  const previous = preferredGroupKey ?? el.cleanupConvSelect.value;
  el.cleanupConvSelect.replaceChildren();

  for (const group of groups) {
    const count = previewBulkCleanup(jobs, {
      scope: 'conversation',
      groupKey: group.key,
    }).sessionCount;
    if (count === 0) continue;
    const opt = document.createElement('option');
    opt.value = group.key;
    opt.textContent = `${group.title} (${count})`;
    el.cleanupConvSelect.append(opt);
  }

  const hasOptions = el.cleanupConvSelect.options.length > 0;
  el.cleanupScopeConv.disabled = !hasOptions;
  el.cleanupConvSelect.disabled = !hasOptions;
  if (hasOptions) {
    const exists = [...el.cleanupConvSelect.options].some((o) => o.value === previous);
    if (exists) {
      el.cleanupConvSelect.value = previous;
    } else {
      const selectedJob = jobs.find((j) => j.job_id === selectedJobId);
      const selectedKey = selectedJob ? conversationGroupKeyForJob(selectedJob) : '';
      const hasSelected = [...el.cleanupConvSelect.options].some((o) => o.value === selectedKey);
      el.cleanupConvSelect.value = hasSelected ? selectedKey : el.cleanupConvSelect.options[0].value;
    }
  } else if (el.cleanupScopeConv.checked) {
    el.cleanupScopeAll.checked = true;
  }
}

function renderBulkCleanupPreview(): void {
  const allPreview = previewBulkCleanup(jobs, { scope: 'all' });
  el.cleanupAllCount.textContent = String(allPreview.sessionCount);

  const scope = selectedCleanupScope();
  el.cleanupConvControls.hidden = scope !== 'conversation';
  el.cleanupAgeControls.hidden = scope !== 'older_than';
  syncCleanupDayPresetPills();

  const preview = previewBulkCleanup(jobs, {
    scope,
    groupKey: el.cleanupConvSelect.value || undefined,
    olderThanDays: selectedCleanupDays(),
  });
  const deleteCli = el.cleanupDeleteCli.checked;

  el.cleanupPreview.replaceChildren();
  el.cleanupPreview.dataset.empty = String(preview.sessionCount === 0);

  const mainLine = document.createElement('div');
  if (preview.sessionCount === 0) {
    mainLine.textContent = t('cleanup.preview_empty');
  } else if (deleteCli) {
    mainLine.textContent =
      preview.sessionCount === 1
        ? t('cleanup.preview_match_one', { cli: preview.cliSessionCount })
        : t('cleanup.preview_match', {
            sessions: preview.sessionCount,
            cli: preview.cliSessionCount,
          });
  } else {
    mainLine.textContent =
      preview.sessionCount === 1
        ? t('cleanup.preview_monitor_only_one')
        : t('cleanup.preview_monitor_only', { sessions: preview.sessionCount });
  }
  el.cleanupPreview.append(mainLine);

  if (preview.sessionCount > 0 && preview.byBackend.size > 0) {
    const breakdown = document.createElement('div');
    breakdown.className = 'cleanup-preview-breakdown mono';
    breakdown.textContent = [...preview.byBackend.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => `${name} ×${count}`)
      .join(' · ');
    el.cleanupPreview.append(breakdown);
  }

  if (preview.skippedActiveCount > 0) {
    const note = document.createElement('div');
    note.className = 'cleanup-preview-note';
    note.textContent = t('cleanup.preview_active_skipped', { count: preview.skippedActiveCount });
    el.cleanupPreview.append(note);
  }

  if (!bulkCleanupBusy) {
    el.cleanupConfirmBtn.disabled = preview.sessionCount === 0;
    el.cleanupConfirmBtn.textContent =
      preview.sessionCount > 0
        ? t('cleanup.confirm_btn', { count: preview.sessionCount })
        : t('cleanup.confirm_btn_empty');
  }
}

function openBulkCleanupDialog(
  preset: { scope?: BulkCleanupScope; groupKey?: string } = {},
): void {
  if (el.bulkCleanupDialog.open) return;
  populateCleanupConversationOptions(preset.groupKey);
  const desiredScope = preset.scope ?? 'all';
  if (desiredScope === 'conversation' && !el.cleanupScopeConv.disabled) {
    el.cleanupScopeConv.checked = true;
  } else if (desiredScope === 'older_than') {
    el.cleanupScopeAge.checked = true;
  } else {
    el.cleanupScopeAll.checked = true;
  }
  el.cleanupDeleteCli.checked = true;
  renderBulkCleanupPreview();
  el.bulkCleanupDialog.showModal();
}

async function runBulkCleanup(): Promise<void> {
  if (bulkCleanupBusy) return;
  const scope = selectedCleanupScope();
  const deleteCli = el.cleanupDeleteCli.checked;
  const args: Record<string, unknown> = {
    scope,
    delete_cli_files: deleteCli,
  };

  if (scope === 'conversation') {
    const groupKey = el.cleanupConvSelect.value;
    const group = groupByMainConversation(jobs).find((g) => g.key === groupKey);
    if (!group) return;
    if (group.conversationId) {
      args.conversation_id = group.conversationId;
    } else if (group.workdir) {
      args.workdir = group.workdir;
    } else {
      args.unlinked = true;
    }
  } else if (scope === 'older_than') {
    args.older_than_days = selectedCleanupDays();
  }

  bulkCleanupBusy = true;
  el.cleanupConfirmBtn.disabled = true;
  el.cleanupCancelBtn.disabled = true;
  el.cleanupConfirmBtn.textContent = t('cleanup.running');

  try {
    const res = await callAppTool<{
      ok?: boolean;
      deleted_sessions?: number;
      removed_job_ids?: string[];
      cli_deleted_count?: number;
      warnings?: string[];
      failed?: Array<{ job_id: string; error: string }>;
    }>('app_bulk_delete_sessions', args);

    if (res?.ok) {
      const removedIds = new Set(res.removed_job_ids ?? []);
      chainTurnCache.clear();
      lastRailRenderKey = '';
      if (selectedJobId && removedIds.has(selectedJobId)) {
        selectedJobId = null;
        selectedDetail = null;
        selectedTranscript = null;
        selectedTranscriptVersion = null;
      }
      el.bulkCleanupDialog.close('confirmed');
      const count = res.deleted_sessions ?? 0;
      const cliCount = res.cli_deleted_count ?? 0;
      const warnParts = [
        ...(res.warnings ?? []),
        ...(res.failed ?? []).map((f) => `${f.job_id}: ${f.error}`),
      ];
      if (warnParts.length > 0) {
        announce(t('status.cleaned_partial_warning', { sessions: count, warning: warnParts[0] }));
      } else if (count === 0) {
        announce(t('status.cleaned_none'));
      } else if (!deleteCli) {
        announce(
          count === 1
            ? t('status.cleaned_history_only_one')
            : t('status.cleaned_history_only', { sessions: count }),
        );
      } else {
        announce(
          count === 1
            ? t('status.cleaned_sessions_one', { cli: cliCount })
            : t('status.cleaned_sessions', { sessions: count, cli: cliCount }),
        );
      }
      await refreshAll();
    }
  } finally {
    bulkCleanupBusy = false;
    el.cleanupCancelBtn.disabled = false;
    renderBulkCleanupPreview();
  }
}

el.clearBtn.addEventListener('click', () => {
  openBulkCleanupDialog({ scope: 'all' });
});

for (const radio of [el.cleanupScopeAll, el.cleanupScopeConv, el.cleanupScopeAge]) {
  radio.addEventListener('change', () => renderBulkCleanupPreview());
}
el.cleanupConvSelect.addEventListener('change', () => {
  el.cleanupScopeConv.checked = true;
  renderBulkCleanupPreview();
});
el.cleanupDaysInput.addEventListener('input', () => {
  el.cleanupScopeAge.checked = true;
  renderBulkCleanupPreview();
});
el.cleanupDayPresets.addEventListener('click', (e) => {
  const pill = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('.cleanup-day-pill');
  if (!pill || !pill.dataset.days) return;
  el.cleanupDaysInput.value = pill.dataset.days;
  el.cleanupScopeAge.checked = true;
  renderBulkCleanupPreview();
});
el.cleanupDeleteCli.addEventListener('change', () => renderBulkCleanupPreview());
el.cleanupConfirmBtn.addEventListener('click', () => {
  void runBulkCleanup();
});
el.bulkCleanupDialog.addEventListener('cancel', (e) => {
  if (bulkCleanupBusy) e.preventDefault();
});
el.bulkCleanupDialog.addEventListener('close', () => {
  el.bulkCleanupDialog.returnValue = '';
});

// Light-dismiss fallback for browsers without native <dialog closedby="any"> (Modern Web Guidance)
if (!('closedBy' in HTMLDialogElement.prototype)) {
  const isOutsideDialog = (e: PointerEvent, dialog: HTMLDialogElement): boolean => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  el.bulkCleanupDialog.addEventListener('pointerdown', (e) => {
    pressedOutside = isOutsideDialog(e, el.bulkCleanupDialog);
  });
  el.bulkCleanupDialog.addEventListener('pointerup', (e) => {
    if (!bulkCleanupBusy && pressedOutside && isOutsideDialog(e, el.bulkCleanupDialog)) {
      el.bulkCleanupDialog.close();
    }
    pressedOutside = false;
  });
}

let collabJoinBusy = false;
const collabJoinSelectedJobIds = new Set<string>();
let collabJoinEligibleJobs: JobSummary[] = [];

function isCustomHarnessForJob(job: JobSummary): boolean {
  if (job.backend === 'custom') return true;
  const h = job.harness_id ? currentConfig?.harnesses?.[job.harness_id] : undefined;
  return h?.type === 'custom';
}

function activeGroupIdForSession(job: JobSummary): string | null {
  const sid = job.session_id;
  if (!sid) return null;
  for (const g of collabGroups) {
    if (g.status !== 'active' || g.archived) continue;
    if (g.peers.some((p) => p.session_id === sid && (!p.harness_id || !job.harness_id || p.harness_id === job.harness_id))) {
      return g.group_id;
    }
  }
  if (job.collab_group_id) {
    const known = collabGroups.find((g) => g.group_id === job.collab_group_id);
    if (known?.status === 'active' && !known.archived) return known.group_id;
  }
  return null;
}

function hasActiveJobForSameSession(job: JobSummary): boolean {
  const sid = job.session_id;
  if (!sid) return false;
  const scope = job.harness_id || job.backend;
  return jobs.some(
    (other) =>
      (other.status === 'running' || other.status === 'queued') &&
      other.session_id === sid &&
      (other.harness_id || other.backend) === scope,
  );
}

function isCollabEligibleJob(job: JobSummary): boolean {
  if (!job.session_id) return false;
  if (job.status === 'running' || job.status === 'queued') return false;
  if (hasActiveJobForSameSession(job)) return false;
  if (isCustomHarnessForJob(job)) return false;
  if (currentConfig?.policy?.auditOnly === true) {
    if (job.role !== 'advisor') return false;
    if (job.sandbox && job.sandbox !== 'read-only') return false;
  }
  return true;
}

function listJoinableSessions(targetGroupId?: string | null): JobSummary[] {
  const latestBySession = new Map<string, JobSummary>();
  for (const job of jobs) {
    if (!job.session_id) continue;
    const key = `${job.harness_id || job.backend}\0${job.session_id}`;
    const prev = latestBySession.get(key);
    const ts = job.finished_at_ms ?? job.started_at_ms;
    const prevTs = prev ? (prev.finished_at_ms ?? prev.started_at_ms) : -1;
    if (!prev || ts >= prevTs) latestBySession.set(key, job);
  }
  const targetGroup = targetGroupId
    ? collabGroups.find((g) => g.group_id === targetGroupId && g.status === 'active' && !g.archived) ?? null
    : null;
  return [...latestBySession.values()]
    .filter((job) => {
      if (!isCollabEligibleJob(job)) return false;
      const existingGroup = activeGroupIdForSession(job);
      if (targetGroup) {
        if (existingGroup && existingGroup !== targetGroup.group_id) return false;
        if (job.conversation_id && job.conversation_id !== targetGroup.conversation_id) {
          return false;
        }
      } else if (existingGroup) {
        // Creating a brand-new group excludes sessions already attached to an active group.
        return false;
      }
      return true;
    })
    .sort((a, b) => (b.finished_at_ms ?? b.started_at_ms) - (a.finished_at_ms ?? a.started_at_ms));
}

function lockedCollabJoinConversationId(): string | null {
  const targetGroupId = el.collabJoinGroupSelect.value || null;
  if (targetGroupId) {
    const group = collabGroups.find((g) => g.group_id === targetGroupId && g.status === 'active' && !g.archived);
    if (group?.conversation_id) return group.conversation_id;
  }
  for (const job of collabJoinEligibleJobs) {
    if (collabJoinSelectedJobIds.has(job.job_id) && job.conversation_id) {
      return job.conversation_id;
    }
  }
  return null;
}

function compatibleJoinJobsForSelection(): JobSummary[] {
  const lockedConv = lockedCollabJoinConversationId();
  if (!lockedConv) {
    const distinctConvs = new Set(
      collabJoinEligibleJobs.map((j) => j.conversation_id).filter((id): id is string => Boolean(id)),
    );
    return distinctConvs.size <= 1 ? collabJoinEligibleJobs : [];
  }
  return collabJoinEligibleJobs.filter((j) => !j.conversation_id || j.conversation_id === lockedConv);
}

function setCollabJoinError(msg: string | null): void {
  if (!msg) {
    el.collabJoinError.textContent = '';
    el.collabJoinError.hidden = true;
    return;
  }
  el.collabJoinError.textContent = msg;
  el.collabJoinError.hidden = false;
}

function updateCollabJoinActionState(): void {
  const isNewGroup = !el.collabJoinGroupSelect.value;
  el.collabJoinNameField.hidden = !isNewGroup;

  const selectedCount = collabJoinSelectedJobIds.size;
  const selectableJobs = compatibleJoinJobsForSelection();
  el.collabJoinSelectedCount.textContent =
    selectedCount > 0 ? t('collab.join_selected_count', { count: selectedCount }) : '';
  el.collabJoinSelectedCount.hidden = selectedCount === 0;
  el.collabJoinSelectAllBtn.hidden =
    selectableJobs.length < 2 || selectableJobs.every((j) => collabJoinSelectedJobIds.has(j.job_id));
  el.collabJoinClearBtn.hidden = selectedCount === 0;
  el.collabJoinSelectAllBtn.disabled = collabJoinBusy;
  el.collabJoinClearBtn.disabled = collabJoinBusy;

  const collabDisabled = currentConfig?.policy?.collabMode === 'off';
  const auditOnly = currentConfig?.policy?.auditOnly === true;
  el.collabJoinDisabledNote.hidden = !collabDisabled;
  el.collabJoinAuditNote.hidden = collabDisabled || !auditOnly;
  if (collabJoinBusy) {
    el.collabJoinSubmitBtn.textContent = t('collab.join_submitting');
  } else if (isNewGroup) {
    el.collabJoinSubmitBtn.textContent =
      selectedCount > 0
        ? t('collab.join_submit_new_count', { count: selectedCount })
        : t('collab.join_submit_new');
  } else {
    el.collabJoinSubmitBtn.textContent =
      selectedCount > 0
        ? t('collab.join_submit_existing_count', { count: selectedCount })
        : t('collab.join_submit_existing');
  }
  el.collabJoinSubmitBtn.disabled = selectedCount === 0 || collabDisabled || collabJoinBusy;
}

function renderCollabJoinSessionList(): void {
  const query = el.collabJoinSessionSearch.value.trim().toLowerCase();
  const hasAny = collabJoinEligibleJobs.length > 0;
  el.collabJoinEmptySessions.hidden = hasAny;
  el.collabJoinSessionSearch.hidden = collabJoinEligibleJobs.length <= 5;
  el.collabJoinSessionList.replaceChildren();

  if (!hasAny) {
    updateCollabJoinActionState();
    return;
  }

  const lockedConv = lockedCollabJoinConversationId();
  const distinctConvCount = new Set(
    collabJoinEligibleJobs.map((j) => j.conversation_id).filter((id): id is string => Boolean(id)),
  ).size;

  const filtered = query
    ? collabJoinEligibleJobs.filter((job) => {
        const hay = [
          job.agent_name,
          job.label,
          job.model,
          job.backend,
          job.session_id,
          job.conversation_title,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return hay.includes(query);
      })
    : collabJoinEligibleJobs;

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'collab-session-empty-filter';
    empty.textContent = t('collab.join_no_matches');
    el.collabJoinSessionList.append(empty);
    updateCollabJoinActionState();
    return;
  }

  for (const job of filtered) {
    const isChecked = collabJoinSelectedJobIds.has(job.job_id);
    const otherConversation = Boolean(
      lockedConv && job.conversation_id && job.conversation_id !== lockedConv && !isChecked,
    );

    const label = document.createElement('label');
    label.className = otherConversation ? 'collab-session-item is-disabled' : 'collab-session-item';
    if (otherConversation) {
      label.title = t('collab.join_other_conversation_hint');
    }

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = job.job_id;
    cb.checked = isChecked;
    cb.disabled = collabJoinBusy || otherConversation;
    cb.addEventListener('change', () => {
      if (cb.checked) collabJoinSelectedJobIds.add(job.job_id);
      else collabJoinSelectedJobIds.delete(job.job_id);
      setCollabJoinError(null);
      if (distinctConvCount > 1) {
        renderCollabJoinSessionList();
      } else {
        updateCollabJoinActionState();
      }
    });

    const copy = document.createElement('span');
    copy.className = 'collab-session-copy';

    const title = document.createElement('span');
    title.className = 'collab-session-title';
    title.textContent = job.agent_name || job.label || job.job_id;

    const meta = document.createElement('span');
    meta.className = 'collab-session-meta mono';
    const shortId = (job.session_id || '').slice(0, 8);
    const metaParts = [backendLabel(job.backend)];
    if (job.model) metaParts.push(job.model);
    if (shortId) metaParts.push(shortId);
    if (distinctConvCount > 1 && job.conversation_title?.trim()) {
      metaParts.push(job.conversation_title.trim());
    }
    meta.textContent = metaParts.join(' · ');

    copy.append(title, meta);
    label.append(cb, copy);
    el.collabJoinSessionList.append(label);
  }
  updateCollabJoinActionState();
}

function populateCollabJoinGroups(preferredGroupId?: string | null, lockedExistingGroupId?: string | null): void {
  const activeGroups = collabGroups.filter((g) => g.status === 'active' && !g.archived);
  const prevValue = preferredGroupId !== undefined ? (preferredGroupId ?? '') : el.collabJoinGroupSelect.value;

  el.collabJoinGroupSelect.replaceChildren();
  if (!lockedExistingGroupId) {
    const createOpt = document.createElement('option');
    createOpt.value = '';
    createOpt.textContent = t('collab.join_new_group');
    el.collabJoinGroupSelect.append(createOpt);
  }
  for (const g of activeGroups) {
    if (lockedExistingGroupId && g.group_id !== lockedExistingGroupId) continue;
    const opt = document.createElement('option');
    opt.value = g.group_id;
    const label = collabGroupDisplayName(g, 'default');
    const peersLabel = t('collab.group_peers_count', { count: g.peers.length });
    opt.textContent = `${label} · ${peersLabel}`;
    el.collabJoinGroupSelect.append(opt);
  }
  const hasPrev = Array.from(el.collabJoinGroupSelect.options).some((o) => o.value === prevValue);
  if (hasPrev) {
    el.collabJoinGroupSelect.value = prevValue;
  } else if (lockedExistingGroupId) {
    el.collabJoinGroupSelect.value = lockedExistingGroupId;
  } else {
    el.collabJoinGroupSelect.value = '';
  }
}

function refreshCollabJoinSessionsForTarget(preselectJobId?: string | null): void {
  const targetGroupId = el.collabJoinGroupSelect.value || null;
  const eligible = listJoinableSessions(targetGroupId);
  if (preselectJobId) {
    const explicitJob = jobs.find((j) => j.job_id === preselectJobId);
    if (explicitJob && isCollabEligibleJob(explicitJob) && !eligible.some((j) => j.job_id === explicitJob.job_id)) {
      eligible.unshift(explicitJob);
    }
  }
  collabJoinEligibleJobs = eligible;
  const eligibleSet = new Set(eligible.map((j) => j.job_id));
  for (const id of [...collabJoinSelectedJobIds]) {
    if (!eligibleSet.has(id)) collabJoinSelectedJobIds.delete(id);
  }
  if (preselectJobId && eligibleSet.has(preselectJobId)) {
    collabJoinSelectedJobIds.add(preselectJobId);
  }
  renderCollabJoinSessionList();
}

function populateCollabJoinDialogOptions(options: { jobId?: string | null; groupId?: string | null; preserveSelection?: boolean } = {}): void {
  const explicitJob = options.jobId ? jobs.find((j) => j.job_id === options.jobId) ?? null : null;
  const lockedExistingGroupId = explicitJob ? activeGroupIdForSession(explicitJob) : null;
  const preferredGroup = lockedExistingGroupId ?? options.groupId;
  populateCollabJoinGroups(preferredGroup, lockedExistingGroupId);
  if (!options.preserveSelection) {
    collabJoinSelectedJobIds.clear();
  }
  refreshCollabJoinSessionsForTarget(options.jobId ?? null);
}

async function openCollabJoinDialog(options: { jobId?: string | null; groupId?: string | null } = {}): Promise<void> {
  if (el.collabJoinDialog.open) return;
  if (collabGroups.length === 0) {
    await loadCollabGroups(false);
  }
  el.collabJoinGroupName.value = '';
  el.collabJoinSessionSearch.value = '';
  el.collabJoinPrompt.value = t('collab.join_prompt_default');
  setCollabJoinError(null);
  populateCollabJoinDialogOptions(options);
  el.collabJoinDialog.showModal();
  if (!el.collabJoinNameField.hidden) {
    el.collabJoinGroupName.focus();
  }
}

async function submitCollabJoin(): Promise<void> {
  if (collabJoinBusy) return;
  const selectedIds = collabJoinEligibleJobs
    .map((j) => j.job_id)
    .filter((id) => collabJoinSelectedJobIds.has(id));
  if (selectedIds.length === 0) {
    setCollabJoinError(t('collab.join_select_at_least_one'));
    return;
  }
  const prompt = el.collabJoinPrompt.value.trim();
  if (!prompt) {
    setCollabJoinError(t('composer.enter_message'));
    el.collabJoinPrompt.focus();
    return;
  }
  const groupId = el.collabJoinGroupSelect.value.trim() || undefined;
  const groupName = !groupId ? el.collabJoinGroupName.value.trim() || undefined : undefined;

  const payload: Record<string, unknown> = {
    job_ids: selectedIds,
    prompt,
    ...(groupId ? { group_id: groupId } : {}),
    ...(groupName ? { group_name: groupName } : {}),
  };

  setCollabJoinError(null);
  collabJoinBusy = true;
  el.collabJoinCancelBtn.disabled = true;
  el.collabJoinGroupSelect.disabled = true;
  el.collabJoinGroupName.disabled = true;
  el.collabJoinSessionSearch.disabled = true;
  el.collabJoinPrompt.disabled = true;
  renderCollabJoinSessionList();

  try {
    const res = await callAppTool<{
      ok?: boolean;
      group_id?: string | null;
      peer_handle?: string | null;
      joined_count?: number;
      failed?: Array<{ session_id?: string; error?: string }>;
    }>('app_collab_join_session', payload, {
      onError: (msg) => setCollabJoinError(msg),
    });
    if (!res?.ok) return;
    el.collabJoinDialog.close('confirmed');
    const joinedCount = res.joined_count ?? selectedIds.length;
    const toast =
      joinedCount > 1
        ? t('collab.joined_multi_toast', { count: joinedCount })
        : t('collab.joined_toast', { handle: res.peer_handle || 'peer' });
    announce(toast);
    await Promise.all([loadCollabGroups(true), refreshAll()]);
    switchTab('collab');
    if (res.group_id) {
      await selectCollabGroup(res.group_id);
      showCollabFeedback(toast, 'success');
    }
  } finally {
    collabJoinBusy = false;
    el.collabJoinCancelBtn.disabled = false;
    el.collabJoinGroupSelect.disabled = false;
    el.collabJoinGroupName.disabled = false;
    el.collabJoinSessionSearch.disabled = false;
    el.collabJoinPrompt.disabled = false;
    renderCollabJoinSessionList();
  }
}

el.collabJoinSessionBtn.addEventListener('click', () => {
  void openCollabJoinDialog();
});
el.collabAddPeerBtn.addEventListener('click', () => {
  void openCollabJoinDialog({ groupId: selectedCollabGroupId });
});
el.joinCollabBtn.addEventListener('click', () => {
  el.moreActionsMenu.open = false;
  if (selectedJobId) {
    void openCollabJoinDialog({ jobId: selectedJobId });
  }
});
el.collabJoinGroupSelect.addEventListener('change', () => {
  setCollabJoinError(null);
  refreshCollabJoinSessionsForTarget();
});
el.collabJoinSessionSearch.addEventListener('input', () => {
  renderCollabJoinSessionList();
});
el.collabJoinSelectAllBtn.addEventListener('click', () => {
  if (collabJoinBusy) return;
  for (const job of compatibleJoinJobsForSelection()) {
    collabJoinSelectedJobIds.add(job.job_id);
  }
  setCollabJoinError(null);
  renderCollabJoinSessionList();
});
el.collabJoinClearBtn.addEventListener('click', () => {
  if (collabJoinBusy) return;
  collabJoinSelectedJobIds.clear();
  setCollabJoinError(null);
  renderCollabJoinSessionList();
});
el.collabJoinSubmitBtn.addEventListener('click', () => {
  void submitCollabJoin();
});
el.collabJoinDialog.addEventListener('cancel', (e) => {
  if (collabJoinBusy) e.preventDefault();
});
el.collabJoinDialog.addEventListener('close', () => {
  el.collabJoinDialog.returnValue = '';
});
if (!('closedBy' in HTMLDialogElement.prototype)) {
  const isOutsideJoinDialog = (e: PointerEvent, dialog: HTMLDialogElement): boolean => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let joinPressedOutside = false;
  el.collabJoinDialog.addEventListener('pointerdown', (e) => {
    joinPressedOutside = isOutsideJoinDialog(e, el.collabJoinDialog);
  });
  el.collabJoinDialog.addEventListener('pointerup', (e) => {
    if (!collabJoinBusy && joinPressedOutside && isOutsideJoinDialog(e, el.collabJoinDialog)) {
      el.collabJoinDialog.close();
    }
    joinPressedOutside = false;
  });
}

interface ArmedConfirmEntry {
  timer: number;
  originalNodes: Node[];
  originalTitle: string;
  originalAriaLabel: string | null;
}

const armedInlineConfirms = new Map<HTMLElement, ArmedConfirmEntry>();

function disarmInlineConfirm(btn: HTMLElement): void {
  const entry = armedInlineConfirms.get(btn);
  if (!entry) return;
  window.clearTimeout(entry.timer);
  armedInlineConfirms.delete(btn);
  btn.replaceChildren(...entry.originalNodes);
  btn.title = entry.originalTitle;
  if (entry.originalAriaLabel !== null) btn.setAttribute('aria-label', entry.originalAriaLabel);
  btn.classList.remove('inline-confirm-armed');
}

function disarmAllInlineConfirms(): void {
  for (const btn of [...armedInlineConfirms.keys()]) {
    disarmInlineConfirm(btn);
  }
}

/**
 * Natural inline two-click confirmation for any UI action that interrupts the
 * Orchestrator/subagent workflow or mutates/deletes session or workspace state.
 * First click arms the button in place for 4s with a clear impact hint;
 * second click within 4s disarms and returns `true` to proceed.
 */
function confirmInlineAction(
  btn: HTMLElement,
  options: {
    confirmLabel: string;
    hint: string;
    feedback?: boolean;
    durationMs?: number;
  },
): boolean {
  if (armedInlineConfirms.has(btn)) {
    disarmInlineConfirm(btn);
    return true;
  }
  // Disarm other stale armed buttons so only one confirmation is active at a time.
  disarmAllInlineConfirms();
  const originalNodes = Array.from(btn.childNodes);
  const originalTitle = btn.title;
  const originalAriaLabel = btn.getAttribute('aria-label');
  const durationMs = options.durationMs ?? 4000;
  const timer = window.setTimeout(() => {
    disarmInlineConfirm(btn);
  }, durationMs);
  armedInlineConfirms.set(btn, {
    timer,
    originalNodes,
    originalTitle,
    originalAriaLabel,
  });
  btn.textContent = options.confirmLabel;
  btn.title = options.hint;
  btn.classList.add('inline-confirm-armed');
  if (options.feedback && !el.steerBar.hidden) {
    showSteerFeedback(options.hint, 'info');
  }
  announce(options.hint);
  return false;
}

async function cancelSelectedJob(triggerBtn: HTMLElement): Promise<void> {
  if (!selectedJobId || !selectedDetail || selectedDetail.job_id !== selectedJobId) return;
  const isComposer = triggerBtn === el.composerStopBtn;
  if (
    !confirmInlineAction(triggerBtn, {
      confirmLabel: isComposer ? t('confirm.stop') : t('confirm.stop_worker'),
      hint: t('confirm.stop_hint'),
      feedback: true,
    })
  ) {
    return;
  }
  const targetJobId = selectedJobId;
  el.cancelBtn.disabled = true;
  el.composerStopBtn.disabled = true;
  const res = await callAppTool('app_cancel_job', { job_id: targetJobId });
  if (!res) {
    if (selectedJobId === targetJobId) {
      el.cancelBtn.disabled = false;
      el.composerStopBtn.disabled = false;
    }
    return;
  }
  announce(t('status.cancellation_requested'));
  await refreshAll();
}

el.cancelBtn.addEventListener('click', () => {
  void cancelSelectedJob(el.cancelBtn);
});

el.composerStopBtn.addEventListener('click', () => {
  void cancelSelectedJob(el.composerStopBtn);
});

async function deleteSessionByJobId(
  targetJobId: string,
  triggerBtn: HTMLButtonElement,
  options: { deletesCliToo?: boolean; closeMenuOnConfirm?: boolean } = {},
): Promise<void> {
  if (!targetJobId) return;
  const deletesCliToo = Boolean(options.deletesCliToo);
  const isMenuItem = triggerBtn.classList.contains('menu-item');
  if (
    !confirmInlineAction(triggerBtn, {
      confirmLabel: isMenuItem
        ? (deletesCliToo ? t('confirm.delete_cli_menu') : t('confirm.delete_session_menu'))
        : t('confirm.delete'),
      hint: deletesCliToo
        ? t('confirm.delete_cli_hint')
        : t('confirm.delete_history_hint'),
      feedback: targetJobId === selectedJobId,
    })
  ) {
    return;
  }
  if (options.closeMenuOnConfirm) el.moreActionsMenu.open = false;
  triggerBtn.disabled = true;
  try {
    const res = await callAppTool<{
      ok?: boolean;
      removed_job_ids?: string[];
      cli_deleted?: boolean;
      deleted_paths?: string[];
    }>('app_delete_session', {
      job_id: targetJobId,
      delete_cli_files: true,
    });
    if (res?.ok) {
      chainTurnCache.clear();
      lastRailRenderKey = '';
      if (selectedJobId === targetJobId) {
        selectedJobId = null;
        selectedDetail = null;
        selectedTranscript = null;
        selectedTranscriptVersion = null;
      }
      announce(
        res.cli_deleted
          ? t('status.deleted_cli_history')
          : t('status.deleted_history'),
      );
      await refreshAll();
    }
  } finally {
    triggerBtn.disabled = false;
  }
}

async function rewindSessionAt(
  triggerBtn: HTMLButtonElement,
  options: {
    mode: 'before_error' | 'to_seq' | 'to_line' | 'drop_last_turns';
    toSeq?: number;
    toLine?: number;
    dropTurns?: number;
    restorePrompt?: string;
    confirmLabel: string;
    hint: string;
    closeMenuOnConfirm?: boolean;
  },
): Promise<void> {
  if (!selectedDetail) return;
  if (
    !confirmInlineAction(triggerBtn, {
      confirmLabel: options.confirmLabel,
      hint: options.hint,
      feedback: true,
    })
  ) {
    return;
  }
  if (options.closeMenuOnConfirm) el.moreActionsMenu.open = false;
  const targetJobId = selectedDetail.job_id;
  const args: Record<string, unknown> = { job_id: targetJobId, mode: options.mode };
  if (options.mode === 'to_seq' && typeof options.toSeq === 'number') args.to_seq = options.toSeq;
  if (options.mode === 'to_line' && typeof options.toLine === 'number') args.to_line = options.toLine;
  if (options.mode === 'drop_last_turns') args.drop_turns = Math.max(1, options.dropTurns ?? 1);

  triggerBtn.disabled = true;
  try {
    const res = await callAppTool<{ ok?: boolean; lines_before?: number; lines_after?: number }>(
      'app_rewind_session',
      args,
    );
    if (res?.ok) {
      loadedEvents = [];
      nextSeq = 0;
      earliestLoadedSeq = null;
      hasMoreEarlierEvents = false;
      selectedTranscriptVersion = null;
      lastRenderedSignature = '';
      chainTurnCache.clear();
      announce(t('status.rewound_session', { before: res.lines_before ?? 0, after: res.lines_after ?? 0 }));
      await refreshAll();
      if (options.restorePrompt && !el.steerBar.hidden) {
        el.steerInput.value = options.restorePrompt;
        el.steerInput.focus();
      }
    }
  } finally {
    triggerBtn.disabled = false;
  }
}

async function forkSessionAt(
  triggerBtn: HTMLButtonElement,
  options: { toSeq?: number; closeMenuOnConfirm?: boolean } = {},
): Promise<void> {
  if (!selectedDetail) return;
  if (options.closeMenuOnConfirm) el.moreActionsMenu.open = false;
  const args: Record<string, unknown> = { job_id: selectedDetail.job_id };
  if (typeof options.toSeq === 'number') {
    args.to_seq = options.toSeq;
  }
  triggerBtn.disabled = true;
  try {
    const res = await callAppTool<{
      ok?: boolean;
      new_session_id?: string;
      forked_job_id?: string;
      job_id?: string;
    }>('app_fork_session', args);
    if (res?.ok) {
      announce(t('status.forked_session', { id: (res.new_session_id || '').slice(0, 8) }));
      await refreshAll();
      const nextId = res.forked_job_id || res.job_id;
      if (nextId) {
        await selectJob(nextId);
        if (!el.steerBar.hidden) {
          el.steerInput.focus();
        }
      }
    }
  } finally {
    triggerBtn.disabled = false;
  }
}

function latestUserPromptText(): string {
  for (let i = loadedEvents.length - 1; i >= 0; i -= 1) {
    const ev = loadedEvents[i];
    if (ev.kind === 'status' && ev.title === 'User prompt') {
      const cleaned = stripContextHeader(ev.text || '');
      if (cleaned) return cleaned;
    }
  }
  return currentCleanPrompt;
}

function triggerDefaultRewind(triggerBtn: HTMLButtonElement, closeMenuOnConfirm: boolean): void {
  const hasTrailingError = Boolean(selectedTranscript?.has_trailing_error);
  if (hasTrailingError) {
    void rewindSessionAt(triggerBtn, {
      mode: 'before_error',
      confirmLabel: closeMenuOnConfirm ? t('confirm.rewind') : t('confirm.rewind_short'),
      hint: t('confirm.rewind_error_hint'),
      closeMenuOnConfirm,
    });
    return;
  }
  void rewindSessionAt(triggerBtn, {
    mode: 'drop_last_turns',
    dropTurns: 1,
    restorePrompt: latestUserPromptText(),
    confirmLabel: closeMenuOnConfirm ? t('confirm.rewind_turn') : t('confirm.rewind_turn_short'),
    hint: t('confirm.rewind_turn_hint'),
    closeMenuOnConfirm,
  });
}

el.rewindPromptBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const firstUserPt = (selectedTranscript?.rewind_points ?? []).find((p) => p.kind === 'user');
  if (!firstUserPt || firstUserPt.raw_line <= 1) return;
  void rewindSessionAt(el.rewindPromptBtn, {
    mode: 'to_line',
    toLine: firstUserPt.raw_line - 1,
    restorePrompt: currentCleanPrompt,
    confirmLabel: t('confirm.undo'),
    hint: t('confirm.undo_hint'),
  });
});

el.inlineForkBtn.addEventListener('click', () => void forkSessionAt(el.inlineForkBtn));
el.forkSessionBtn.addEventListener('click', () => {
  void forkSessionAt(el.forkSessionBtn, { closeMenuOnConfirm: true });
});
el.rewindSessionBtn.addEventListener('click', () => triggerDefaultRewind(el.rewindSessionBtn, true));
el.deleteSessionBtn.addEventListener('click', () => {
  if (!selectedJobId || !selectedDetail) return;
  const deletesCliToo =
    Boolean(selectedDetail.session_id) &&
    selectedTranscript?.source === 'cli' &&
    selectedTranscript.capabilities.delete !== false;
  void deleteSessionByJobId(selectedJobId, el.deleteSessionBtn, {
    deletesCliToo,
    closeMenuOnConfirm: true,
  });
});

async function writeClipboardText(text: string): Promise<boolean> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback for sandboxed / remote-control browser iframes.
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.insetBlockStart = '-9999px';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

async function copyText(text: string, btn: HTMLButtonElement, label: string): Promise<void> {
  try {
    const copied = await writeClipboardText(text);
    if (!copied) throw new Error('clipboard unavailable');
    announce(t('status.copied_item', { label }));
    const existingTimer = copyResetTimers.get(btn);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
    }
    if (btn.classList.contains('icon-action-btn')) {
      const usesDataTooltip = btn.dataset.tooltip !== undefined;
      if (usesDataTooltip && btn.dataset.origTooltip === undefined) {
        btn.dataset.origTooltip = btn.dataset.tooltip ?? '';
      }
      if (!usesDataTooltip && btn.dataset.origTitle === undefined) {
        btn.dataset.origTitle = btn.title;
      }
      if (btn.dataset.origAria === undefined) {
        btn.dataset.origAria = btn.getAttribute('aria-label') ?? '';
      }
      const existingIcon = btn.querySelector('svg');
      if (existingIcon && !existingIcon.dataset.checkIcon) {
        (btn as HTMLButtonElement & { _origIcon?: SVGElement })._origIcon = existingIcon;
        const checkIcon = createCheckIcon();
        checkIcon.dataset.checkIcon = '1';
        existingIcon.replaceWith(checkIcon);
      }
      if (usesDataTooltip) btn.dataset.tooltip = t('action.copied');
      else btn.title = t('action.copied');
      btn.setAttribute('aria-label', t('action.copied'));
      const timer = window.setTimeout(() => {
        copyResetTimers.delete(btn);
        const origIcon = (btn as HTMLButtonElement & { _origIcon?: SVGElement })._origIcon;
        const curIcon = btn.querySelector('svg');
        if (origIcon && curIcon && curIcon.dataset.checkIcon) {
          curIcon.replaceWith(origIcon);
        }
        if (usesDataTooltip) btn.dataset.tooltip = btn.dataset.origTooltip ?? '';
        else btn.title = btn.dataset.origTitle ?? '';
        if (btn.dataset.origAria) btn.setAttribute('aria-label', btn.dataset.origAria);
        else btn.removeAttribute('aria-label');
      }, 1200);
      copyResetTimers.set(btn, timer);
      return;
    }
    if (btn.dataset.origLabel === undefined) {
      btn.dataset.origLabel = btn.textContent ?? '';
    }
    btn.textContent = t('action.copied');
    const timer = window.setTimeout(() => {
      copyResetTimers.delete(btn);
      btn.textContent = btn.dataset.origLabel ?? '';
    }, 1200);
    copyResetTimers.set(btn, timer);
  } catch {
    announce(t('status.copy_failed', { label }));
  }
}

el.copySessionBtn.addEventListener('click', () => {
  const sid = el.copySessionBtn.dataset.sessionId;
  if (sid) void copyText(sid, el.copySessionBtn, t('copy.session_id'));
  el.moreActionsMenu.open = false;
});

el.copyOutputBtn.addEventListener('click', () => {
  const text = selectedDetail?.final_output || selectedDetail?.error || '';
  if (text) void copyText(text, el.copyOutputBtn, t('copy.output'));
});

function exportCurrentMarkdown(triggerBtn: HTMLButtonElement): void {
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
  void copyText(lines.join('\n'), triggerBtn, t('copy.markdown'));
}

el.exportMdBtn.addEventListener('click', () => {
  exportCurrentMarkdown(el.exportMdBtn);
  el.moreActionsMenu.open = false;
});

el.inlineExportBtn.addEventListener('click', () => {
  exportCurrentMarkdown(el.inlineExportBtn);
});

async function sendCurrentToChat(triggerBtn: HTMLElement, closeMenuOnConfirm: boolean): Promise<void> {
  if (!selectedDetail || !canSendChat) return;
  if (
    !confirmInlineAction(triggerBtn, {
      confirmLabel: triggerBtn === el.inlineSendBtn ? `${t('action.send_to_chat')}?` : `${t('menu.send_to_chat')}?`,
      hint: t('confirm.send_chat_hint'),
      feedback: true,
    })
  ) {
    return;
  }
  if (closeMenuOnConfirm) el.moreActionsMenu.open = false;
  const summary = `Worker ${selectedDetail.label || selectedDetail.job_id} (${selectedDetail.model}, status=${selectedDetail.status}${selectedDetail.session_id ? `, session_id=${selectedDetail.session_id}` : ''}):\n\n${selectedDetail.final_output || selectedDetail.error || ''}`;
  try {
    await app.sendMessage({ role: 'user', content: [{ type: 'text', text: summary }] });
    announce(t('status.sent_to_chat'));
  } catch {
    announce(t('status.send_chat_failed'));
  }
}

el.sendChatBtn.addEventListener('click', () => {
  void sendCurrentToChat(el.sendChatBtn, true);
});

el.inlineSendBtn.addEventListener('click', () => {
  void sendCurrentToChat(el.inlineSendBtn, false);
});

function toggleChangesCardFiles(): void {
  if (!selectedJobId || el.changesCardFiles.childElementCount === 0) return;
  const key = `changes:${selectedJobId}`;
  const nextOpen = !(collapsibleState.get(key) ?? false);
  collapsibleState.set(key, nextOpen);
  el.worktreeBar.dataset.open = String(nextOpen);
  el.changesCardHeader.setAttribute('aria-expanded', String(nextOpen));
  el.changesCardFiles.hidden = !nextOpen;
}

el.changesCardHeader.addEventListener('click', (e) => {
  if ((e.target as HTMLElement | null)?.closest('.changes-card-actions')) return;
  toggleChangesCardFiles();
});

el.changesCardHeader.addEventListener('keydown', (e) => {
  if (e.target !== el.changesCardHeader) return;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    toggleChangesCardFiles();
  }
});

el.wtDiffBtn.addEventListener('click', async (e) => {
  e.stopPropagation();
  if (!selectedJobId || !selectedDetail || selectedDetail.job_id !== selectedJobId) return;
  const targetJobId = selectedJobId;
  el.wtDiffBtn.disabled = true;
  try {
    const res = await callAppTool<{ status?: string; diff_stat?: string; diff?: string }>('app_worktree_action', {
      job_id: targetJobId,
      action: 'diff',
    });
    if (selectedJobId !== targetJobId) return;
    if (res) {
      el.wtDiffPre.textContent = [res.status, res.diff_stat, res.diff].filter(Boolean).join('\n\n') || '(Working tree clean)';
      el.wtDiffDetails.hidden = false;
      el.wtDiffDetails.open = true;
    }
  } finally {
    if (selectedJobId === targetJobId) el.wtDiffBtn.disabled = false;
  }
});

el.wtApplyBtn.addEventListener('click', async (e) => {
  e.stopPropagation();
  if (!selectedJobId || !selectedDetail || selectedDetail.job_id !== selectedJobId) return;
  if (
    !confirmInlineAction(el.wtApplyBtn, {
      confirmLabel: t('confirm.apply'),
      hint: t('confirm.apply_hint'),
      feedback: true,
    })
  ) {
    return;
  }
  const targetJobId = selectedJobId;
  el.wtApplyBtn.disabled = true;
  el.wtApplyBtn.textContent = t('worktree.applying');
  try {
    const raw = await app.callServerTool({
      name: 'app_worktree_action',
      arguments: { job_id: targetJobId, action: 'apply' },
    });
    if (selectedJobId !== targetJobId) return;
    if (raw?.isError) {
      const errBlock = raw.content?.find((b) => b.type === 'text');
      const msg = errBlock && 'text' in errBlock ? String(errBlock.text) : 'Apply failed (conflict detected).';
      el.wtDiffPre.textContent = `${t('worktree.apply_aborted')}\n\n${msg}`;
      el.wtDiffDetails.hidden = false;
      el.wtDiffDetails.open = true;
      announce(t('worktree.apply_conflict'));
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
    el.wtApplyBtn.textContent = t('btn.apply');
    el.wtApplyBtn.disabled = Boolean(
      !selectedDetail ||
      selectedDetail.job_id !== selectedJobId ||
      selectedDetail.status === 'running' ||
      selectedDetail.status === 'queued',
    );
  }
});

el.wtRemoveBtn.addEventListener('click', async (e) => {
  e.stopPropagation();
  if (!selectedJobId || !selectedDetail || selectedDetail.job_id !== selectedJobId) return;
  if (
    !confirmInlineAction(el.wtRemoveBtn, {
      confirmLabel: t('confirm.discard'),
      hint: t('confirm.discard_hint'),
      feedback: true,
    })
  ) {
    return;
  }
  const targetJobId = selectedJobId;
  el.wtRemoveBtn.disabled = true;
  try {
    const res = await callAppTool<{ removed?: boolean }>('app_worktree_action', {
      job_id: targetJobId,
      action: 'remove',
    });
    if (!res) return;
    if (selectedJobId === targetJobId) {
      el.wtDiffDetails.hidden = true;
    }
    announce(t('worktree.discarded'));
    await refreshAll();
  } finally {
    if (selectedJobId === targetJobId) el.wtRemoveBtn.disabled = false;
  }
});

function formatTransportBadge(transport?: string | null): string | null {
  switch (transport) {
    case 'pi-rpc':
      return 'RPC';
    case 'codex-app-server':
      return 'App-Server';
    case 'claude-stream-json':
    case 'qwen-stream-json':
    case 'amp-stream-json':
      return 'Stream-JSON';
    case 'acp':
      return 'ACP';
    case 'droid-jsonrpc':
      return 'JSON-RPC';
    case 'one-shot':
      return 'One-Shot';
    default:
      return null;
  }
}

function showSteerFeedback(msg: string, tone: 'info' | 'success' | 'error' = 'info'): void {
  el.steerFeedback.textContent = msg;
  el.steerFeedback.dataset.tone = tone;
  el.steerFeedback.hidden = !msg;
  if (msg) el.steerLinksRow.hidden = false;
  announce(msg);
}

async function mutateQueueItem(
  targetJobId: string,
  args: Record<string, unknown>,
  successMsg: string,
  focusFollowupIdAfter?: string | null,
): Promise<boolean> {
  if (queueMutationInFlight) return false;
  queueMutationInFlight = true;
  try {
    const raw = await app.callServerTool({
      name: 'app_steer_job',
      arguments: {
        job_id: targetJobId,
        ...args,
      },
    });
    if (selectedJobId !== targetJobId) return false;
    if (raw?.isError) {
      const errBlock = raw.content?.find((b) => b.type === 'text');
      const msg = errBlock && 'text' in errBlock ? String(errBlock.text) : t('composer.queue_update_failed');
      showSteerFeedback(msg, 'error');
      return false;
    }
    lastQueueRenderKey = '';
    showSteerFeedback(successMsg, 'success');
    await refreshAll();
    if (focusFollowupIdAfter && selectedJobId === targetJobId) {
      requestAnimationFrame(() => {
        const editBtn = el.steerQueueList.querySelector<HTMLButtonElement>(
          `button[data-edit-followup-id="${CSS.escape(focusFollowupIdAfter)}"]`,
        );
        editBtn?.focus();
      });
    }
    return true;
  } catch (err) {
    if (selectedJobId === targetJobId) {
      showSteerFeedback(err instanceof Error ? err.message : t('composer.queue_update_failed'), 'error');
    }
    return false;
  } finally {
    queueMutationInFlight = false;
  }
}

function renderSteerQueue(job: JobDetail): void {
  const items = Array.isArray(job.queued_followups) ? job.queued_followups : [];
  if (items.length === 0) {
    editingFollowupId = null;
    editingFollowupDraft = '';
    lastQueueRenderKey = '';
    el.steerQueuePanel.hidden = true;
    el.steerQueueList.replaceChildren();
    return;
  }

  if (editingFollowupId && !items.some((item) => item.followup_id === editingFollowupId)) {
    editingFollowupId = null;
    editingFollowupDraft = '';
  }

  el.steerQueuePanel.hidden = queuePanelCollapsed;
  el.steerQueuedPill.setAttribute('aria-expanded', String(!queuePanelCollapsed));

  // Preserve active inline input focus across background polling ticks unless the queue structure changed.
  const queueSig = `${job.job_id}|${queuePanelCollapsed}|${editingFollowupId ?? ''}|${items
    .map((it) => `${it.followup_id}:${it.index}:${it.prompt}:${it.reasoning_effort ?? ''}:${it.label ?? ''}`)
    .join('||')}`;
  if (queueSig === lastQueueRenderKey) return;
  const activeEditRow =
    editingFollowupId && el.steerQueueList.contains(document.activeElement)
      ? el.steerQueueList.querySelector<HTMLLIElement>(
          `li[data-followup-row="${CSS.escape(editingFollowupId)}"]`,
        )
      : null;
  lastQueueRenderKey = queueSig;

  if (!activeEditRow) {
    el.steerQueueList.replaceChildren();
  }
  const nextRows: HTMLLIElement[] = [];
  items.forEach((item, idx) => {
    const posLabel = `#${idx + 1}`;
    const isEditing = editingFollowupId === item.followup_id;
    if (isEditing && activeEditRow) {
      const badge = activeEditRow.querySelector<HTMLElement>('.steer-queue-index');
      if (badge) badge.textContent = posLabel;
      nextRows.push(activeEditRow);
      return;
    }

    const li = document.createElement('li');
    li.className = 'steer-queue-item';
    li.dataset.followupRow = item.followup_id;

    if (isEditing) {
      const form = document.createElement('form');
      form.className = 'steer-queue-edit-form';
      const idxBadge = document.createElement('span');
      idxBadge.className = 'steer-queue-index mono';
      idxBadge.textContent = posLabel;

      const inputId = `queue-edit-${item.followup_id}`;
      const lbl = document.createElement('label');
      lbl.className = 'visually-hidden';
      lbl.htmlFor = inputId;
      lbl.textContent = t('composer.edit_queued', { pos: posLabel });

      const inp = document.createElement('input');
      inp.type = 'text';
      inp.id = inputId;
      inp.className = 'steer-queue-edit-input';
      inp.value = editingFollowupDraft || item.prompt;
      inp.autocomplete = 'off';
      inp.spellcheck = false;

      let editCompEndAt: number | null = null;
      inp.addEventListener('compositionend', (ev) => {
        editCompEndAt = ev.timeStamp;
      });
      inp.addEventListener('input', () => {
        editingFollowupDraft = inp.value;
      });
      inp.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          const fid = item.followup_id;
          editingFollowupId = null;
          editingFollowupDraft = '';
          lastQueueRenderKey = '';
          renderSteerQueue(job);
          requestAnimationFrame(() => {
            el.steerQueueList
              .querySelector<HTMLButtonElement>(`button[data-edit-followup-id="${CSS.escape(fid)}"]`)
              ?.focus();
          });
          return;
        }
        if (ev.key === 'Enter') {
          ev.preventDefault();
          if (
            ev.isComposing ||
            ev.keyCode === 229 ||
            (editCompEndAt !== null && Math.abs(ev.timeStamp - editCompEndAt) < 50)
          ) {
            return;
          }
          form.requestSubmit();
        }
      });

      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'queue-action-btn';
      saveBtn.textContent = t('btn.save');
      saveBtn.setAttribute('aria-label', t('composer.save_queued_aria', { pos: posLabel }));

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'queue-action-btn';
      cancelBtn.textContent = t('btn.cancel');
      cancelBtn.setAttribute('aria-label', t('composer.cancel_queued_aria', { pos: posLabel }));
      cancelBtn.addEventListener('click', () => {
        const fid = item.followup_id;
        editingFollowupId = null;
        editingFollowupDraft = '';
        lastQueueRenderKey = '';
        renderSteerQueue(job);
        requestAnimationFrame(() => {
          el.steerQueueList
            .querySelector<HTMLButtonElement>(`button[data-edit-followup-id="${CSS.escape(fid)}"]`)
            ?.focus();
        });
      });

      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const nextPrompt = inp.value.trim();
        if (!nextPrompt) {
          showSteerFeedback(t('composer.queued_empty_err'), 'error');
          inp.focus();
          return;
        }
        const fid = item.followup_id;
        saveBtn.disabled = true;
        cancelBtn.disabled = true;
        const ok = await mutateQueueItem(
          job.job_id,
          { mode: 'edit_followup', followup_id: fid, prompt: nextPrompt },
          t('composer.queue_updated', { pos: posLabel }),
          fid,
        );
        if (ok) {
          editingFollowupId = null;
          editingFollowupDraft = '';
          lastQueueRenderKey = '';
          if (selectedDetail && selectedDetail.job_id === job.job_id) {
            renderSteerQueue(selectedDetail);
          }
        } else {
          saveBtn.disabled = false;
          cancelBtn.disabled = false;
          inp.focus();
        }
      });

      form.append(idxBadge, lbl, inp, saveBtn, cancelBtn);
      li.append(form);
      nextRows.push(li);
      requestAnimationFrame(() => {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      });
      return;
    }

    const main = document.createElement('div');
    main.className = 'steer-queue-item-main';
    const idxBadge = document.createElement('span');
    idxBadge.className = 'steer-queue-index mono';
    idxBadge.textContent = posLabel;

    const promptSpan = document.createElement('span');
    promptSpan.className = 'steer-queue-prompt';
    promptSpan.textContent = item.prompt;
    promptSpan.title = item.prompt;
    main.append(idxBadge, promptSpan);

    if (item.reasoning_effort) {
      const effSpan = document.createElement('span');
      effSpan.className = 'steer-queue-meta';
      effSpan.textContent = formatEffortLabel(item.reasoning_effort);
      main.append(effSpan);
    }

    const actions = document.createElement('div');
    actions.className = 'steer-queue-actions';

    if (items.length > 1) {
      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'queue-action-btn';
      upBtn.textContent = '↑';
      upBtn.disabled = idx === 0;
      upBtn.setAttribute('aria-label', t('composer.move_up_aria', { pos: posLabel }));
      upBtn.title = t('composer.move_up');
      upBtn.addEventListener('click', () => {
        void mutateQueueItem(
          job.job_id,
          { mode: 'edit_followup', followup_id: item.followup_id, new_index: idx - 1 },
          t('composer.queue_moved', { pos: `#${idx}` }),
        );
      });

      const downBtn = document.createElement('button');
      downBtn.type = 'button';
      downBtn.className = 'queue-action-btn';
      downBtn.textContent = '↓';
      downBtn.disabled = idx === items.length - 1;
      downBtn.setAttribute('aria-label', t('composer.move_down_aria', { pos: posLabel }));
      downBtn.title = t('composer.move_down');
      downBtn.addEventListener('click', () => {
        void mutateQueueItem(
          job.job_id,
          { mode: 'edit_followup', followup_id: item.followup_id, new_index: idx + 1 },
          t('composer.queue_moved', { pos: `#${idx + 2}` }),
        );
      });
      actions.append(upBtn, downBtn);
    }

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'queue-action-btn';
    editBtn.dataset.editFollowupId = item.followup_id;
    editBtn.textContent = t('btn.edit');
    editBtn.setAttribute('aria-label', t('composer.edit_queued', { pos: posLabel }));
    editBtn.addEventListener('click', () => {
      editingFollowupId = item.followup_id;
      editingFollowupDraft = item.prompt;
      lastQueueRenderKey = '';
      renderSteerQueue(job);
    });

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'queue-action-btn queue-action-danger';
    removeBtn.textContent = '×';
    removeBtn.setAttribute('aria-label', t('composer.remove_queued_aria', { pos: posLabel }));
    removeBtn.title = t('composer.remove_from_queue');
    removeBtn.addEventListener('click', () => {
      if (
        !confirmInlineAction(removeBtn, {
          confirmLabel: t('confirm.remove'),
          hint: t('confirm.remove_queue_hint', { pos: posLabel }),
          feedback: true,
        })
      ) {
        return;
      }
      void mutateQueueItem(
        job.job_id,
        { mode: 'remove_followup', followup_id: item.followup_id },
        t('composer.queue_removed', { pos: posLabel }),
      );
    });

    actions.append(editBtn, removeBtn);
    li.append(main, actions);
    nextRows.push(li);
  });

  if (!activeEditRow) {
    el.steerQueueList.append(...nextRows);
  } else {
    for (const child of [...el.steerQueueList.children]) {
      if (child !== activeEditRow) child.remove();
    }
    const editPos = nextRows.indexOf(activeEditRow);
    for (let i = 0; i < nextRows.length; i += 1) {
      const row = nextRows[i];
      if (!row || row === activeEditRow) continue;
      if (editPos >= 0 && i < editPos) {
        el.steerQueueList.insertBefore(row, activeEditRow);
      } else {
        el.steerQueueList.append(row);
      }
    }
  }
}

function renderSteerBar(job: JobDetail): void {
  const isActive = job.status === 'running' || job.status === 'queued';
  const canResume = Boolean(job.session_id);
  const queuedItems = Array.isArray(job.queued_followups) ? job.queued_followups : [];
  const queued = Math.max(job.pending_followups ?? 0, queuedItems.length);
  const hasFrom = Boolean(job.steered_from_job_id);
  const hasTo = Boolean(job.steered_to_job_id);
  const showComposer = isActive || canResume;
  el.steerBar.hidden = !showComposer && !hasFrom && !hasTo;
  el.steerForm.hidden = !showComposer;

  el.steerQueuedPill.hidden = queued <= 0;
  el.steerClearQueueBtn.hidden = queued <= 0;
  if (queued > 0) {
    const arrow = queuePanelCollapsed ? '▸' : '▾';
    el.steerQueuedPill.textContent = t('composer.queued_count', { count: queued, arrow });
  }
  renderSteerQueue(job);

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
    const hasDraft = el.steerInput.value.trim().length > 0;
    const isLiveSteerable = job.status === 'running' && job.live_steerable === true;
    el.steerInput.placeholder = isLiveSteerable
      ? t('composer.placeholder_live')
      : t('composer.placeholder_queue');
    el.steerFollowupBtn.title = t('composer.queue_followup_title');
    el.steerFollowupBtn.setAttribute('aria-label', t('composer.queue_followup'));
    el.composerStopBtn.hidden = hasDraft;
    el.composerStopBtn.disabled = false;
    el.steerFollowupBtn.hidden = !hasDraft;
    el.steerLiveBtn.hidden = !hasDraft;
    el.steerLiveBtn.disabled = false;
    if (!armedInlineConfirms.has(el.steerLiveBtn)) {
      el.steerLiveBtn.textContent = isLiveSteerable ? t('composer.steer_live') : t('composer.queue_next');
      el.steerLiveBtn.title = isLiveSteerable
        ? t('composer.steer_live_title')
        : t('composer.queue_next_title');
    }
    el.steerInterruptBtn.hidden = !hasDraft;
    // Keep topbar clean when composer stop square is already visible
    el.cancelBtn.hidden = true;
    const waitingSession = job.status === 'running' && !job.session_id;
    el.steerInterruptBtn.disabled = waitingSession;
    el.steerInterruptBtn.title = waitingSession
      ? t('composer.waiting_session_title')
      : t('composer.interrupt_title');
  } else if (canResume) {
    el.steerInput.placeholder = t('composer.placeholder_followup');
    el.steerFollowupBtn.title = t('composer.send_followup');
    el.steerFollowupBtn.setAttribute('aria-label', t('composer.send_followup'));
    el.composerStopBtn.hidden = true;
    el.steerFollowupBtn.hidden = false;
    el.steerLiveBtn.hidden = true;
    el.steerInterruptBtn.hidden = true;
  }
}

el.steerQueuedPill.addEventListener('click', () => {
  queuePanelCollapsed = !queuePanelCollapsed;
  lastQueueRenderKey = '';
  if (selectedDetail) renderSteerBar(selectedDetail);
});

el.steerClearQueueBtn.addEventListener('click', async () => {
  const targetJobId = selectedJobId;
  if (!targetJobId) return;
  if (
    !confirmInlineAction(el.steerClearQueueBtn, {
      confirmLabel: t('confirm.clear_queue'),
      hint: t('confirm.clear_queue_hint'),
      feedback: true,
    })
  ) {
    return;
  }
  el.steerClearQueueBtn.disabled = true;
  try {
    const raw = await app.callServerTool({
      name: 'app_steer_job',
      arguments: {
        job_id: targetJobId,
        mode: 'clear_queue',
      },
    });
    if (selectedJobId !== targetJobId) return;
    if (raw?.isError) {
      const errBlock = raw.content?.find((b) => b.type === 'text');
      const msg = errBlock && 'text' in errBlock ? String(errBlock.text) : 'Failed to clear queued follow-ups.';
      showSteerFeedback(msg, 'error');
      return;
    }
    const sc = raw?.structuredContent as { cleared_count?: number } | undefined;
    const count = typeof sc?.cleared_count === 'number' ? sc.cleared_count : 0;
    showSteerFeedback(
      count > 0
        ? (count === 1 ? t('composer.cleared_queue_one') : t('composer.cleared_queue', { count }))
        : t('composer.queue_already_empty'),
      'success',
    );
    await refreshAll();
  } catch (err) {
    if (selectedJobId === targetJobId) {
      showSteerFeedback(err instanceof Error ? err.message : 'Failed to clear queue.', 'error');
    }
  } finally {
    el.steerClearQueueBtn.disabled = false;
  }
});

async function submitSteer(mode: 'followup' | 'steer' | 'interrupt'): Promise<void> {
  if (!selectedJobId || !selectedDetail || selectedDetail.job_id !== selectedJobId) return;
  const targetJobId = selectedJobId;
  const prompt = el.steerInput.value.trim();
  if (!prompt) {
    showSteerFeedback(t('composer.enter_message'), 'error');
    el.steerInput.focus();
    return;
  }
  el.steerFollowupBtn.disabled = true;
  el.steerLiveBtn.disabled = true;
  el.steerInterruptBtn.disabled = true;
  try {
    const raw = await app.callServerTool({
      name: 'app_steer_job',
      arguments: {
        job_id: targetJobId,
        prompt,
        mode,
      },
    });
    if (selectedJobId !== targetJobId) return;
    if (raw?.isError) {
      const errBlock = raw.content?.find((b) => b.type === 'text');
      const msg = errBlock && 'text' in errBlock ? String(errBlock.text) : 'Steer failed.';
      showSteerFeedback(msg, 'error');
      return;
    }
    const data = (raw?.structuredContent as { status?: string; job_id?: string; queued_count?: number } | undefined) ?? {};
    el.steerInput.value = '';
    if (data.status === 'steered_live') {
      await refreshAll();
      if (selectedJobId === targetJobId) {
        showSteerFeedback(t('composer.injected_live'), 'success');
      }
    } else if (data.status === 'queued_front') {
      queuePanelCollapsed = false;
      lastQueueRenderKey = '';
      await refreshAll();
      if (selectedJobId === targetJobId) {
        showSteerFeedback(t('composer.queued_front'), 'success');
      }
    } else if (data.status === 'queued_followup') {
      queuePanelCollapsed = false;
      lastQueueRenderKey = '';
      await refreshAll();
      if (selectedJobId === targetJobId) {
        showSteerFeedback(t('composer.queued_pos', { pos: data.queued_count ?? 1 }), 'success');
      }
    } else if (data.status === 'started' && data.job_id) {
      await refreshAll();
      if (selectedJobId === targetJobId) {
        await selectJob(data.job_id);
        showSteerFeedback(t('composer.continued_in', { id: data.job_id }), 'success');
      }
    } else {
      await refreshAll();
    }
  } catch (err) {
    if (selectedJobId === targetJobId) {
      showSteerFeedback(String(err), 'error');
    }
  } finally {
    el.steerFollowupBtn.disabled = false;
    el.steerLiveBtn.disabled = false;
    if (selectedDetail && selectedDetail.job_id === selectedJobId) {
      renderSteerBar(selectedDetail);
    }
  }
}

el.steerInput.addEventListener('compositionend', (e) => {
  lastSteerCompositionEndAt = e.timeStamp;
});

el.steerInput.addEventListener('input', () => {
  disarmInlineConfirm(el.steerFollowupBtn);
  disarmInlineConfirm(el.steerLiveBtn);
  disarmInlineConfirm(el.steerInterruptBtn);
  if (selectedDetail) renderSteerBar(selectedDetail);
});

el.steerInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (
      e.isComposing ||
      e.keyCode === 229 ||
      (lastSteerCompositionEndAt !== null && Math.abs(e.timeStamp - lastSteerCompositionEndAt) < 50)
    ) {
      return;
    }
    el.steerForm.requestSubmit();
  }
});

el.steerForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!selectedDetail) return;
  const isActive = selectedDetail.status === 'running' || selectedDetail.status === 'queued';
  if (isActive && el.steerInput.value.trim()) {
    if (
      !confirmInlineAction(el.steerFollowupBtn, {
        confirmLabel: t('confirm.queue'),
        hint: t('confirm.queue_active_hint'),
        feedback: true,
      })
    ) {
      return;
    }
  }
  void submitSteer('followup');
});

el.steerLiveBtn.addEventListener('click', () => {
  if (!selectedDetail || !el.steerInput.value.trim()) {
    void submitSteer('steer');
    return;
  }
  const isLiveSteerable = selectedDetail.status === 'running' && selectedDetail.live_steerable === true;
  if (
    !confirmInlineAction(el.steerLiveBtn, {
      confirmLabel: isLiveSteerable ? `${t('composer.steer_live')}?` : `${t('composer.queue_next')}?`,
      hint: isLiveSteerable ? t('composer.steer_live_title') : t('composer.queue_next_title'),
      feedback: true,
    })
  ) {
    return;
  }
  void submitSteer('steer');
});

el.steerInterruptBtn.addEventListener('click', () => {
  if (!selectedDetail || !el.steerInput.value.trim()) {
    void submitSteer('interrupt');
    return;
  }
  if (
    !confirmInlineAction(el.steerInterruptBtn, {
      confirmLabel: t('confirm.interrupt'),
      hint: t('confirm.interrupt_hint'),
      feedback: true,
    })
  ) {
    return;
  }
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
  if (currentConfigPath) void copyText(currentConfigPath, el.copyConfigPathBtn, t('copy.config_path'));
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
  deselectedDiscoveredKeys.clear();
  renderDiscoverPanel();
});

el.discoverImportBtn.addEventListener('click', () => {
  importSelectedDiscoveredModels();
});

function disarmResetConfirm(): void {
  resetConfirmArmed = false;
  if (resetConfirmTimer !== null) {
    window.clearTimeout(resetConfirmTimer);
    resetConfirmTimer = null;
  }
  el.resetConfigBtn.textContent = t('btn.reset_defaults');
  el.resetConfigBtn.classList.remove('danger-btn');
}

el.resetConfigBtn.addEventListener('click', async () => {
  if (!resetConfirmArmed) {
    resetConfirmArmed = true;
    el.resetConfigBtn.textContent = t('confirm.reset');
    el.resetConfigBtn.classList.add('danger-btn');
    showBanner(t('confirm.reset_banner'), 'info');
    resetConfirmTimer = window.setTimeout(() => {
      disarmResetConfirm();
    }, 4000);
    return;
  }
  disarmResetConfirm();
  const res = await callAppTool<{ ok?: boolean; config?: UserConfig; config_path?: string; revision?: string; backup_path?: string }>('app_reset_config', {});
  if (res?.config) {
    currentConfig = structuredClone(res.config);
    persistedAuditOnly = res.config.policy?.auditOnly === true;
    currentConfigPath = res.config_path || currentConfigPath;
    if (res.revision) currentConfigRevision = res.revision;
    openHarnessIds.clear();
    openModelIds.clear();
    selectedDiscoveredKeys.clear();
    deselectedDiscoveredKeys.clear();
    clearedEffortPickingModels.clear();
    renderSettings(currentConfig);
    applyEffectiveLocale();
    savedConfigSnapshotJson = canonicalConfigJson(currentConfig);
    pendingRawAuditOnlyMerge = null;
    disarmRefreshConfirm();
    if (!el.discoverPanel.hidden) renderDiscoverPanel();
    const bakNote = res.backup_path ? ` (${res.backup_path})` : '';
    showBanner(`${t('settings.reset_done')}${bakNote}`, 'success');
  }
});

el.addHarnessBtn.addEventListener('click', () => {
  if (!currentConfig) return;
  const presets = allHarnessPresets(currentConfig);
  const selectedKey = el.harnessPresetSelect?.value || '';
  const preset =
    presets.find((p) => p.key === selectedKey) ||
    FALLBACK_HARNESS_PRESETS[FALLBACK_HARNESS_PRESETS.length - 1];

  let id: string;
  const existingHidden =
    preset.tier === 'native' &&
    currentConfig.harnesses[preset.idBase] &&
    !isHarnessVisible(currentConfig.harnesses[preset.idBase])
      ? currentConfig.harnesses[preset.idBase]
      : null;

  if (existingHidden) {
    id = existingHidden.id;
    existingHidden.userAdded = true;
    existingHidden.enabled = true;
    if (preset.model) {
      const existingModel = currentConfig.models.find(
        (m) => m.harness === id && (m.id === preset.model!.id || m.model === preset.model!.model),
      );
      if (existingModel) {
        existingModel.userAdded = true;
      } else {
        const profileId = uniqueProfileId(currentConfig, preset.model.id);
        currentConfig.models.push({
          ...structuredClone(preset.model),
          id: profileId,
          harness: id,
          userAdded: true,
        });
      }
    }
  } else {
    id = uniqueHarnessId(currentConfig, preset.idBase);
    currentConfig.harnesses[id] = {
      id,
      ...structuredClone(preset.harness),
      userAdded: true,
    };
    if (preset.model) {
      const profileId = uniqueProfileId(currentConfig, preset.model.id);
      currentConfig.models.push({
        ...structuredClone(preset.model),
        id: profileId,
        harness: id,
        userAdded: true,
      });
    }
  }
  openHarnessIds.add(id);
  renderSettings(currentConfig);
  showBanner(t('settings.added_harness', { label: presetDisplayLabel(preset), id }), 'info');
});

el.addModelBtn.addEventListener('click', () => {
  if (!currentConfig) return;
  const firstVisible =
    Object.values(currentConfig.harnesses).find((h) => isHarnessVisible(h) && h.enabled) ||
    Object.values(currentConfig.harnesses).find((h) => isHarnessVisible(h));
  if (!firstVisible) {
    showBanner(t('settings.enable_harness_first'), 'error');
    return;
  }
  const firstHarness = firstVisible.id;
  const idx = currentConfig.models.length + 1;
  const id = uniqueProfileId(currentConfig, `model-${idx}`);
  currentConfig.models.push({
    id,
    label: t('settings.custom_model_label', { n: idx }),
    harness: firstHarness,
    model: 'model-slug',
    role: 'both',
    userAdded: true,
    supportedEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  });
  openModelIds.add(id);
  renderSettings(currentConfig);
});

el.cfgUiLocale.addEventListener('change', () => {
  syncFormScalarsToConfig();
  applyEffectiveLocale();
});

for (const scalarEl of [
  el.cfgMaxWorkers,
  el.cfgDefaultSandbox,
  el.cfgDefaultExec,
  el.cfgDefaultAdvisor,
  el.cfgFallbackExec,
  el.cfgFallbackAdvisor,
  el.cfgPersistHistory,
  el.cfgPersistThinking,
  el.polDelegationMode,
  el.polAgyMode,
  el.polAuditOnly,
  el.polRequireAudit,
  el.polReviewMode,
  el.polCollabMode,
  el.polExecRetries,
  el.polAdvisorRetries,
  el.polAutoFallback,
  el.polParallel,
  el.polSkipFrontend,
  el.polSkipText,
  el.polSkipTrivial,
  el.polCustomNotes,
]) {
  const ev = scalarEl.tagName === 'INPUT' && (scalarEl as HTMLInputElement).type !== 'checkbox' || scalarEl.tagName === 'TEXTAREA'
    ? 'input'
    : 'change';
  scalarEl.addEventListener(ev, () => {
    syncFormScalarsToConfig();
  });
}

el.auditOnlyToggleBtn.addEventListener('click', () => {
  void toggleAuditOnlyQuick();
});

function applyPendingRawAuditOnlyMerge(cfg: UserConfig): UserConfig {
  if (pendingRawAuditOnlyMerge === null) return cfg;
  const fallbackPolicy = currentConfig?.policy;
  const merged = structuredClone(cfg);
  merged.policy = {
    ...(merged.policy ?? fallbackPolicy),
    auditOnly: pendingRawAuditOnlyMerge,
  } as UserConfig['policy'];
  return merged;
}

function reconcilePendingAuditOnlyIntoRawJson(): void {
  if (pendingRawAuditOnlyMerge === null) return;
  try {
    const parsed = JSON.parse(el.rawJsonTextarea.value) as UserConfig;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    el.rawJsonTextarea.value = JSON.stringify(applyPendingRawAuditOnlyMerge(parsed), null, 2);
    pendingRawAuditOnlyMerge = null;
  } catch {
    // Keep pendingRawAuditOnlyMerge until raw JSON becomes valid.
  }
}

el.rawJsonTextarea.addEventListener('change', () => {
  reconcilePendingAuditOnlyIntoRawJson();
});

el.settingsForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!currentConfig) return;
  if (lastSyncedRawJson && el.rawJsonTextarea.value.trim() !== lastSyncedRawJson.trim()) {
    try {
      const parsed = JSON.parse(el.rawJsonTextarea.value) as UserConfig;
      const merged = applyPendingRawAuditOnlyMerge(parsed);
      void saveConfig(merged);
    } catch (err) {
      showBanner(t('settings.invalid_json', { err: String(err) }), 'error');
    }
    return;
  }
  syncFormScalarsToConfig();
  void saveConfig(applyPendingRawAuditOnlyMerge(currentConfig));
});

el.applyRawJsonBtn.addEventListener('click', () => {
  try {
    const parsed = JSON.parse(el.rawJsonTextarea.value) as UserConfig;
    const merged = applyPendingRawAuditOnlyMerge(parsed);
    void saveConfig(merged);
  } catch (err) {
    showBanner(t('settings.invalid_json', { err: String(err) }), 'error');
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void refreshAll();
});

app.ontoolresult = (result) => {
  const sc = result?.structuredContent as
    | { jobs?: JobSummary[]; focus_job_id?: string | null; focus_seq?: number }
    | undefined;
  if (sc?.jobs) {
    applyJobList(sc.jobs);
    const switched = applyRequestedFocus(sc.focus_job_id, sc.focus_seq);
    if (!switched && selectedJobId) void refreshSelectedJob();
  }
};

function syncHostTheme(theme: 'light' | 'dark'): void {
  applyDocumentTheme(theme);
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

let hostLocaleRaw: string | null = null;

function effectiveLocaleSource(): string {
  const pref = currentConfig?.uiLocale?.trim();
  if (pref && pref.toLowerCase() !== 'auto') return pref;
  return hostLocaleRaw || navigator.language;
}

function applyEffectiveLocale(force = false): void {
  const changed = setLocale(effectiveLocaleSource());
  if (!changed && !force) return;
  document.title = t('app.monitor_title');
  applyStaticI18n();
  lastRailRenderKey = '';
  lastRenderedSignature = '';
  lastQueueRenderKey = '';
  renderJobList();
  renderEarlierEventsPill();
  if (el.bulkCleanupDialog.open) {
    populateCleanupConversationOptions();
    renderBulkCleanupPreview();
  } else {
    syncCleanupDayPresetPills();
  }
  if (el.collabJoinDialog.open) {
    populateCollabJoinDialogOptions({
      groupId: el.collabJoinGroupSelect.value || null,
      preserveSelection: true,
    });
  }
  if (selectedDetail) {
    renderDetailChrome(selectedDetail);
    renderThread(selectedDetail, true);
  }
  if (lastUsageAnalytics) {
    renderUsageAnalytics(lastUsageAnalytics);
  }
  if (activeTab === 'collab') {
    renderCollabGroupList();
    renderCollabDetail();
  }
  if (currentConfig && settingsRendered) {
    renderSettings(currentConfig);
    if (!el.discoverPanel.hidden) renderDiscoverPanel();
  } else {
    renderAuditOnlyToggle();
  }
}

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) syncHostTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.locale) {
    hostLocaleRaw = ctx.locale;
    applyEffectiveLocale();
  }
};

window.addEventListener('languagechange', () => {
  if (!hostLocaleRaw) applyEffectiveLocale();
});

el.railViewTree.addEventListener('click', () => {
  if (railViewMode !== 'tree') {
    railViewMode = 'tree';
    renderJobList();
  }
});

el.railViewList.addEventListener('click', () => {
  if (railViewMode !== 'list') {
    railViewMode = 'list';
    renderJobList();
  }
});

async function bootstrapLightConfig(): Promise<void> {
  if (currentConfig) return;
  const data = await callAppTool<{ config?: UserConfig; config_path?: string; config_error?: string | null; revision?: string }>('app_get_config', {});
  if (data?.config && !currentConfig) {
    currentConfig = structuredClone(data.config);
    persistedAuditOnly = currentConfig.policy?.auditOnly === true;
    currentConfigPath = data.config_path || '';
    if (data.revision) currentConfigRevision = data.revision;
    if (currentConfig.policy) {
      currentConfig.policy.delegationMode = currentConfig.policy.delegationMode || 'on-demand';
      currentConfig.policy.agyOrchestratorMode = currentConfig.policy.agyOrchestratorMode || 'hybrid';
      currentConfig.policy.collabMode = currentConfig.policy.collabMode || 'on-demand';
      currentConfig.policy.auditOnly = currentConfig.policy.auditOnly === true;
    }
    savedConfigSnapshotJson = canonicalConfigJson(currentConfig);
    pendingRawAuditOnlyMerge = null;
    applyEffectiveLocale();
    renderAuditOnlyToggle();
    renderJobList();
    if (activeTab === 'settings' && !settingsRendered) {
      renderSettings(currentConfig);
    }
    if (data.config_error) {
      showBanner(
        t('settings.config_parse_warning', { error: data.config_error }),
        'error',
      );
    }
  }
}

async function init(): Promise<void> {
  applyEffectiveLocale(true);
  await app.connect();
  const caps = app.getHostCapabilities();
  canSendChat = Boolean(caps?.message);
  const ctx = app.getHostContext();
  if (ctx?.theme) syncHostTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx?.locale) hostLocaleRaw = ctx.locale;
  applyEffectiveLocale(true);
  await Promise.allSettled([bootstrapLightConfig(), refreshAll()]);
}

void init();
