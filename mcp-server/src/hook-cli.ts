import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { COLLAB_GRANT_NONCE_KEY, isCollabGrantTool, isPlainInitialDispatch, issueCollabGrant, resolveTrustedEnvConversationId } from "./collab-grants.ts";
import {
  activeDefaultProfile,
  atomicWriteFileSync,
  collectHarnessEnvSecrets,
  getEffectiveModelEfforts,
  getModelDefaultEffort,
  getModelUserGatedEfforts,
  loadUserConfig,
  resolveConfigPath,
  type UserConfig,
} from "./user-config.ts";
import {
  isStrictlyInsidePath,
  isSupportedPlanName,
  isValidConversationId,
  issuePlanGrant,
  normalizeContainmentPath,
  planDataDir as dataDir,
  type PlanGrantTool,
} from "./plan-grants.ts";
import { redactTextSecrets } from "./history.ts";
import { isLostSignal, isPidAlive } from "./live-signals.ts";

type Fields = Record<string, unknown>;
interface HookInput {
  conversationId?: string;
  modelName?: string;
  cwd?: string;
  workspacePaths?: string[];
  artifactDirectoryPath?: string;
  transcriptPath?: string;
  toolCall?: { name: string; args: Fields };
  terminationReason?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readObject(file: string): Fields {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // Missing, stale or partially written signals are harmless.
  }
  return {};
}

interface SwarmContext {
  role: "coordinator" | "worker";
  swarmId: string;
  title: string;
  memberName: string;
  activeWorkers: number;
}

function isRecord(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function samePath(a: string, b: string) {
  return normalizeContainmentPath(a) === normalizeContainmentPath(b);
}

function checkedDirectory(root: string, dir: string) {
  if (!fs.lstatSync(dir).isDirectory()) return false;
  const real = fs.realpathSync(dir);
  return samePath(real, dir) && isStrictlyInsidePath(root, real);
}

// Only transcripts can be read partially. All other inputs must fit in full.
function readSwarmFile(root: string, file: string, limit: number, options: { prefix?: boolean; budget?: { remaining: number } } = {}) {
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile()) throw new Error("Expected a regular swarm file");
  const real = fs.realpathSync(file);
  if (!samePath(real, file) || !isStrictlyInsidePath(root, real)) throw new Error("Redirected swarm file");
  const fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const current = fs.lstatSync(file, { bigint: true });
    if (!opened.isFile() || !current.isFile() || !samePath(fs.realpathSync(file), real) ||
        [before, current].some(stat => stat.dev !== opened.dev || stat.ino !== opened.ino)) {
      throw new Error("Swarm file changed while opening");
    }
    if (!options.prefix && opened.size > limit) throw new Error("Oversized swarm file");
    if (options.budget) {
      if (opened.size > options.budget.remaining) throw new Error("Swarm read budget exceeded");
      options.budget.remaining -= Number(opened.size);
    }
    const buffer = Buffer.alloc(Number(opened.size > limit ? limit : opened.size));
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null);
      if (!count) throw new Error("Short swarm read");
      bytes += count;
    }
    if (!options.prefix && fs.fstatSync(fd, { bigint: true }).size !== opened.size) throw new Error("Swarm file changed");
    return { buffer, oversized: opened.size > bytes };
  } finally {
    fs.closeSync(fd);
  }
}

interface Assignment {
  swarmId: string;
  sender: string;
  assignedName: string;
}

const assignmentHeader = /^You have just started\. Your assignment \(recorded on the board as #\d+ for @([^)]+)\):/;
const systemPreamble = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n";

// Scan string boundaries only. JSON.parse validates nesting, keys and escapes and
// decodes the content. Only a string in the outer object may be cut short.
function parseOversizedStep(prefix: string): Fields {
  let inString = false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] === '"') {
      inString = !inString;
    } else if (inString && prefix[i] === "\\") {
      const escape = prefix.slice(i, i + 6);
      if (escape === "\\" || /^\\u[\da-fA-F]{0,3}$/.test(escape)) {
        prefix = prefix.slice(0, i);
        break;
      }
      i++;
    }
  }
  return JSON.parse(inString ? prefix + '"}' : prefix);
}

function transcriptAssignment(input: HookInput, artifactDir: string): Assignment | null {
  try {
    const file = clean(input.transcriptPath) || path.join(artifactDir, ".system_generated", "logs", "transcript.jsonl");
    const { buffer, oversized } = readSwarmFile(artifactDir, file, 4096, { prefix: true });
    const newline = buffer.indexOf(10);
    const partial = oversized && newline < 0;
    const line = new TextDecoder("utf-8", { fatal: true }).decode(
      newline < 0 ? buffer : buffer.subarray(0, newline), { stream: partial },
    );
    const step = partial ? parseOversizedStep(line) : JSON.parse(line);
    if (step.step_index !== 0 || step.source !== "SYSTEM" || step.type !== "SYSTEM_MESSAGE" ||
        typeof step.content !== "string") return null;
    const content = step.content.startsWith(systemPreamble) ? step.content.slice(systemPreamble.length) : step.content;
    const message = /^\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content=/.exec(content);
    if (!message) return null;
    const sender = message[1]!;
    const assignedName = assignmentHeader.exec(content.slice(message[0].length))?.[1];
    return assignedName && isValidConversationId(sender) && sender !== clean(input.conversationId)
      ? { swarmId: sender, sender, assignedName } : null;
  } catch {
    return null;
  }
}

function messageAssignment(msg: Fields, id: string): Assignment | null {
  const meta = msg.sourceMetadata;
  if (clean(msg.recipient) !== id || !isRecord(meta) || !isRecord(meta.tool) ||
      !isRecord(meta.tool.toolCall) || clean(meta.tool.toolCall.name) !== "swarm") return null;
  const assignedName = assignmentHeader.exec(clean(msg.content))?.[1];
  const sender = clean(msg.sender);
  const root = clean(meta.rootConversationId);
  const swarmId = isValidConversationId(root) ? root : sender;
  if (!assignedName || !isValidConversationId(sender) || sender === id || swarmId === id) return null;
  return { swarmId, sender, assignedName };
}

function findMessageAssignment(artifactDir: string, id: string): Assignment | null {
  const messages = path.join(artifactDir, ".system_generated", "messages");
  const budget = { remaining: 256 * 1024 };
  let candidates = 0;
  let found: Assignment | null = null;
  for (const dir of [path.join(messages, "undelivered"), messages]) {
    if (!fs.existsSync(dir) || !checkedDirectory(artifactDir, dir)) continue;
    const entries = fs.opendirSync(dir, { bufferSize: 1 });
    try {
      for (let i = 0; i < 32 && candidates < 8 && budget.remaining > 0; i++) {
        const entry = entries.readSync();
        if (!entry) break;
        if (!entry.isFile() || entry.name === "read.json" || !entry.name.endsWith(".json")) continue;
        candidates++;
        try {
          const { buffer } = readSwarmFile(artifactDir, path.join(dir, entry.name), 64 * 1024, { budget });
          const msg = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
          const assignment = isRecord(msg) && messageAssignment(msg, id);
          if (!assignment) continue;
          if (found && (found.swarmId !== assignment.swarmId || found.assignedName !== assignment.assignedName ||
              found.sender !== assignment.sender)) return null;
          found = assignment;
        } catch {
          // Ignore stale, malformed or oversized messages within the candidate budget.
        }
      }
    } finally {
      entries.closeSync();
    }
  }
  return found;
}

function isSwarmObserver(name: string) {
  return /^(?:monitor|narrator)(?:-\d+)?$/.test(name);
}

function isActiveWorkAgent(name: string, member: unknown) {
  return isRecord(member) && clean(member.role) === "worker" && member.killed === false && !isSwarmObserver(name);
}

function swarmText(value: string, env: NodeJS.ProcessEnv, config: UserConfig) {
  // Redact before clipping so a secret crossing the length limit cannot leak a prefix.
  return redact(value, env, config).replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 80);
}

function detectSwarmContext(input: HookInput): SwarmContext | null {
  const id = clean(input.conversationId);
  const dir = clean(input.artifactDirectoryPath);
  if (!isValidConversationId(id) || !dir) return null;
  try {
    const artifactDir = fs.realpathSync(dir);
    const brainRoot = path.dirname(artifactDir);
    if (!fs.statSync(artifactDir).isDirectory() || !samePath(artifactDir, path.join(brainRoot, id))) return null;
    const roster = path.join(".system_generated", "swarm", "members.json");
    const coordinator = fs.existsSync(path.join(artifactDir, roster));
    let assignment: Assignment | null = null;
    if (!coordinator) {
      assignment = transcriptAssignment(input, artifactDir);
      // A helper's transcript identifies its parent worker. Only swarm messages
      // can link that sender to the root coordinator.
      if (!assignment || !fs.existsSync(path.join(brainRoot, assignment.sender, roster))) {
        const message = findMessageAssignment(artifactDir, id);
        if (!message || (assignment && (assignment.sender !== message.sender ||
            assignment.assignedName !== message.assignedName))) return null;
        assignment = message;
      }
    }
    const swarmId = assignment?.swarmId ?? id;
    const coordDir = assignment ? path.join(brainRoot, swarmId) : artifactDir;
    if (!checkedDirectory(brainRoot, coordDir)) return null;
    const { buffer } = readSwarmFile(coordDir, path.join(coordDir, roster), 256 * 1024);
    const { title, members } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
    if (!isRecord(members)) return null;
    const entries = Object.entries(members);
    const coordinators = entries.filter(([, m]) => isRecord(m) && clean(m.role) === "coordinator");
    const leader = coordinators[0]?.[1];
    if (coordinators.length !== 1 || !isRecord(leader) || leader.killed !== false ||
        clean(leader.conversation_id) !== swarmId) return null;
    const byId = (target: string) => entries.filter(([, m]) => isRecord(m) && clean(m.conversation_id) === target);
    if (assignment && byId(swarmId).length !== 1) return null;
    const matches = byId(id);
    if (matches.length !== 1) return null;
    const [name, member] = matches[0]!;
    if (assignment) {
      if (name !== assignment.assignedName || !isActiveWorkAgent(name, member)) return null;
      if (assignment.sender !== swarmId) {
        const senders = byId(assignment.sender);
        if (senders.length !== 1 || !isActiveWorkAgent(...senders[0]!)) return null;
      }
    }
    const activeWorkers = entries.filter(([key, m]) => isActiveWorkAgent(key, m)).length;
    return {
      role: assignment ? "worker" : "coordinator", swarmId, activeWorkers,
      title: clean(title), memberName: name,
    };
  } catch {
    return null;
  }
}

function hookConfig(env: NodeJS.ProcessEnv) {
  const configPath = resolveConfigPath({ ...env, HARNESSES_DATA_DIR: dataDir(env) });
  return loadUserConfig(env, configPath);
}

function redact(message: string, env: NodeJS.ProcessEnv, config = hookConfig(env)) {
  return redactTextSecrets(message, collectHarnessEnvSecrets(config, env));
}

function inject(message: string, env: NodeJS.ProcessEnv, config?: UserConfig) {
  const systemMessage = redact(message, env, config);
  return { injectSteps: [{ systemMessage: { systemMessage } }] };
}

export function handleSessionStart(input: HookInput, env = process.env) {
  const config = hookConfig(env);
  const { policy, defaultSandbox: sandbox } = config;
  function describeProfile(role: "execution" | "advisor") {
    const profile = activeDefaultProfile(config, role);
    if (!profile) return "none";
    const defaultEffort = getModelDefaultEffort(profile, role);
    const efforts = getEffectiveModelEfforts(profile, role);
    const choices = efforts.length ? efforts : defaultEffort ? [defaultEffort] : [];
    const marked = choices.map((entry) => entry === defaultEffort ? entry + "*" : entry);
    const gated = getModelUserGatedEfforts(profile, role);
    return [
      profile.id,
      marked.length && `[${marked.join(", ")}]`,
      gated?.length && `(gated: ${gated.join(", ")})`,
    ].filter(Boolean).join(" ");
  }
  const enabled = Object.values(config.harnesses).filter((h) => h.enabled).map((h) => h.id);
  const guidance = {
    hybrid: "Combine native work with delegated tasks under delegationMode.",
    "external-executor": "Delegate workspace edits via StartTask, StartBatch or ResumeTask, subject to exemptions.",
    off: "Use the normal delegation policy without AGY-specific routing.",
  };
  const auditOnly = policy.auditOnly === true;
  const requireAudit = policy.requireAudit === true;
  const modeGuidance = auditOnly
    ? "Audit-only mode is ON: perform all coding, edits, and tests directly in Antigravity; only invoke harnesses-orchestrator_run for read-only Advisor audits (role='advisor', sandbox='read-only'). Execution and write-enabled worker dispatches are blocked."
    : guidance[policy.agyOrchestratorMode];
  const requireAuditGuidance = requireAudit
    ? "Mandatory audit mode is ON (policy.requireAudit=true): before ending any turn that modified non-exempt workspace code, run a read-only Advisor audit (role='advisor', sandbox='read-only') via harnesses-orchestrator_run. The Stop hook enforces this."
    : "";
  const light = /orchestrator|hydrogen|helium/i.test(input.modelName ?? "");
  const root = clean(env.PLUGIN_ROOT) || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const swarm = detectSwarmContext(input);
  const title = swarm ? swarmText(swarm.title, env, config) : "";
  let briefing = "";
  if (swarm?.role === "worker") {
    const memberName = swarmText(swarm.memberName, env, config);
    briefing = auditOnly
      ? `Swarm worker (@${memberName}${title ? ` in "${title}"` : ""}): audit-only mode is ON — direct workspace edits are allowed for your assigned slice; only read-only Advisor audits may use harnesses-orchestrator_run.`
      : `Swarm worker (@${memberName}${title ? ` in "${title}"` : ""}): direct workspace edits are allowed for your assigned slice; use harnesses-orchestrator_run only when your brief requests an external CLI or cross-model audit.`;
  } else if (swarm && swarm.activeWorkers > 0) {
    briefing = auditOnly
      ? `Active swarm (${title ? `"${title}", ` : ""}${swarm.activeWorkers} active worker(s)): coordinate via swarm tools; audit-only mode is ON so external CLIs are restricted to read-only Advisor review.`
      : `Active swarm (${title ? `"${title}", ` : ""}${swarm.activeWorkers} active worker(s)): coordinate via swarm tools; external CLIs remain available for cross-model execution or Advisor review.`;
  }
  return inject([
    `harnesses-orchestrator_run (${light ? "AGY Orchestrator / light executor" : "AGY"}): enabled=${enabled.join(", ") || "none"}`,
    `defaultExecutionProfile=${describeProfile("execution")} defaultAdvisorProfile=${describeProfile("advisor")} defaultSandbox=${sandbox}`,
    `delegationMode=${policy.delegationMode} agyOrchestratorMode=${policy.agyOrchestratorMode}. ${modeGuidance}`,
    `advisorReviewMode=${policy.advisorReviewMode} collabMode=${policy.collabMode ?? "on-demand"} auditOnly=${auditOnly} requireAudit=${requireAudit} enableParallel=${policy.enableParallel} autoFallback=${policy.autoFallback}`,
    `Exemptions: skipFrontend=${policy.skipFrontend} skipPureText=${policy.skipPureText} skipTrivial=${policy.skipTrivial}`,
    `wait_script=${path.join(root, "bin", "wait.mjs")} live_dir=${path.join(dataDir(env), "live")}`,
    requireAuditGuidance,
    clean(policy.customNotes),
    briefing,
  ].filter(Boolean).join("\n"), env, config);
}

const dispatchTools = new Set(["StartTask", "ResumeTask", "RunTask", "StartBatch"]);
const writeTools = new Set(["edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content"]);

function tiny(value: unknown) {
  return typeof value === "string" && value.length <= 300 && value.split(/\r\n?|\n/).length <= 5;
}

// Resolve new files against the deepest existing directory, including junctions.
function canonicalPath(value: string): string {
  let ancestor = path.resolve(value);
  const suffix: string[] = [];
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return path.resolve(value);
    suffix.unshift(path.basename(ancestor));
    ancestor = parent;
  }
  return path.join(fs.realpathSync(ancestor), ...suffix);
}

function relativeInside(root: string, target: string) {
  const relative = path.relative(canonicalPath(root), target);
  return path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)
    ? null
    : relative;
}

function grantArtifactPlans(input: HookInput, original: Fields, tool: PlanGrantTool, cwd: string, env: NodeJS.ProcessEnv) {
  const conversationId = clean(input.conversationId);
  const artifactDir = clean(input.artifactDirectoryPath);
  if (!isValidConversationId(conversationId) || !artifactDir) return;
  let root: string;
  try {
    root = fs.realpathSync(artifactDir);
    if (!fs.statSync(root).isDirectory()) return;
  } catch {
    return;
  }

  const tasks = tool === "StartBatch"
    ? (Array.isArray(original.tasks) ? original.tasks.slice(0, 10) : [])
    : [original];
  const plans = new Map<string, { target: string; count: number }>();
  for (const task of tasks) {
    if (!task || typeof task !== "object" || Array.isArray(task)) continue;
    const file = clean(task.plan_file) || clean(original.plan_file);
    if (!file || !isSupportedPlanName(path.basename(file))) continue;
    const workdir = clean(task.workdir) || clean(original.workdir) || cwd;
    try {
      const target = fs.realpathSync(path.resolve(workdir, file));
      if (!isStrictlyInsidePath(root, target) || !isSupportedPlanName(path.basename(target)) ||
          !fs.statSync(target).isFile()) continue;
      const key = normalizeContainmentPath(target);
      const plan = plans.get(key) ?? { target, count: 0 };
      plan.count++;
      plans.set(key, plan);
    } catch {
      // A missing plan must not prevent other batch items from being authorized.
    }
  }
  for (const { target, count } of plans.values()) {
    try {
      issuePlanGrant({ target, conversationId, tool, count, env });
    } catch {
      // The server will reject unauthorized plans if grant storage is unavailable.
    }
  }
}

function isExemptWrite(
  name: string,
  args: Fields,
  absolute: string,
  relative: string,
  policy: UserConfig["policy"],
) {
  const file = path.basename(absolute);
  if (policy.skipPureText && (/\.(md|markdown|mdx|txt|rst|adoc)$/i.test(file) ||
      /^(README|LICENSE|CHANGELOG)$/i.test(file))) return true;
  if (policy.skipFrontend && (/\.(html?|css|scss|sass|less|svg|vue|svelte|jsx|tsx)$/i.test(file) ||
      /(?:^|[\\/])(web|frontend|ui|styles|public|i18n)[\\/]/i.test(relative))) return true;
  if (policy.skipTrivial && name === "edit_file") {
    const edits = Array.isArray(args.Edits) ? args.Edits : [args];
    if (edits.length === 1 && tiny(edits[0]?.Target) && tiny(edits[0]?.Replacement)) return true;
  }
  return false;
}

function hookStatePath(input: HookInput, env: NodeJS.ProcessEnv): string | null {
  const id = clean(input.conversationId);
  if (!id) return null;
  const dir = path.join(dataDir(env), "live");
  const hash = createHash("sha256").update(id).digest("hex");
  const stateDir = input.artifactDirectoryPath ? path.join(input.artifactDirectoryPath, "scratch") : dir;
  return path.join(stateDir, `.hook-state-${hash}.json`);
}

function readHookState(input: HookInput, env: NodeJS.ProcessEnv): { path: string | null; id: string; state: Fields } {
  const id = clean(input.conversationId);
  const statePath = hookStatePath(input, env);
  if (!statePath) return { path: null, id, state: {} };
  const raw = readObject(statePath);
  return { path: statePath, id, state: raw.conversationId === id ? raw : {} };
}

function writeHookState(statePath: string, id: string, state: Fields) {
  atomicWriteFileSync(statePath, JSON.stringify({ ...state, conversationId: id }));
}

function markAuditPending(input: HookInput, env: NodeJS.ProcessEnv) {
  const { path: statePath, id, state } = readHookState(input, env);
  if (!statePath) return;
  try {
    writeHookState(statePath, id, {
      ...state,
      auditLastEditAtMs: Date.now(),
      auditBlocks: 0,
    });
  } catch {
    // Best-effort tracking; never block tool calls on state write errors.
  }
}

function isReadOnlyAdvisorTask(task: Fields, defaults: Fields = {}): boolean {
  const role = clean(task.role) || clean(defaults.role);
  if (role !== "advisor") return false;
  const sandbox = clean(task.sandbox) || clean(defaults.sandbox) || "read-only";
  return sandbox === "read-only";
}

function dispatchMayEditWorkspace(tool: string, original: Fields): boolean {
  if (!dispatchTools.has(tool)) return false;
  if (tool === "StartBatch" && Array.isArray(original.tasks)) {
    return original.tasks.some((task) => isRecord(task) && !isReadOnlyAdvisorTask(task, original));
  }
  return !isReadOnlyAdvisorTask(original);
}

function isCompletedReadOnlyAdvisorJob(job: Fields): boolean {
  if (job.status !== "done") return false;
  return job.role === "advisor" && job.sandbox === "read-only";
}

function isActiveReadOnlyAdvisorJob(job: Fields): boolean {
  return (job.status === "running" || job.status === "queued") &&
    isPidAlive(job.server_pid) &&
    job.role === "advisor" &&
    job.sandbox === "read-only";
}

export function handlePreToolUse(input: HookInput, env = process.env) {
  const { name, args } = input.toolCall ?? {};
  if (!name || !args || typeof args !== "object" || Array.isArray(args)) return {};
  const lazy = name === "call_mcp_tool" || name === "CallMcpTool";
  if (lazy && args.ServerName !== "harnesses-orchestrator_run") return {};
  const tool = lazy ? clean(args.ToolName) : name.replace(/^mcp_harnesses-orchestrator_run_/, "");
  const cwd = clean(input.cwd) || clean(input.workspacePaths?.[0]);
  if (isCollabGrantTool(tool)) {
    const original = lazy ? args.Arguments ?? {} : args;
    if (!isRecord(original) || ![Object.prototype, null].includes(Object.getPrototypeOf(original))) return {};
    const hookConvId = clean(input.conversationId);
    const { conversation_title: title, conversation_id: owner, workdir } = original;
    if (owner != null && typeof owner !== "string") {
      return { decision: "deny", reason: "Invalid conversation_id parameter." };
    }
    if (hookConvId && clean(owner) && clean(owner) !== hookConvId) {
      return {
        decision: "deny",
        reason: "Conflicting conversation_id: caller attempted to target a different conversation than the active Antigravity session.",
      };
    }
    const patches: Fields = {};
    const validSession = isValidConversationId(hookConvId);
    if (validSession && !clean(owner)) patches.conversation_id = hookConvId;
    const initialDispatch = dispatchTools.has(tool) && tool !== "ResumeTask";
    const owned = owner === undefined || (typeof owner === "string" && (!owner.trim() || owner.trim() === hookConvId));
    if (owned && (tool === "StartTask" || tool === "RunTask" || tool === "StartBatch")) {
      grantArtifactPlans(input, original, tool, cwd, env);
    }
    if (initialDispatch && cwd && (workdir == null || (typeof workdir === "string" && !workdir.trim()))) {
      patches.workdir = cwd;
    }
    if (initialDispatch && owned && (title == null || (typeof title === "string" && !title.trim()))) {
      const swarm = detectSwarmContext(input);
      if (swarm?.role === "worker") {
        const config = hookConfig(env);
        const label = swarmText(swarm.title, env, config) || "Swarm";
        const memberName = swarmText(swarm.memberName, env, config);
        patches.conversation_title = redact(`${label} · @${memberName}`, env, config).slice(0, 120);
      }
    }
    const postPatchArgs: Fields = { ...original, ...patches };
    delete postPatchArgs[COLLAB_GRANT_NONCE_KEY];
    let nonce: string | null = null;
    const trusted = resolveTrustedEnvConversationId(env) === hookConvId;
    const autoBatchCollab =
      tool === "StartBatch" &&
      original.collab !== false &&
      Array.isArray(original.tasks) &&
      original.tasks.length >= 2 &&
      hookConfig(env).policy.collabMode === "auto-batch";
    if (validSession && !trusted && (autoBatchCollab || !isPlainInitialDispatch(tool, original))) {
      try {
        nonce = issueCollabGrant({ conversationId: hookConvId, tool, args: postPatchArgs, env });
      } catch {
        // The server enforces authorization if storage is unavailable.
      }
    }
    if (nonce) {
      patches[COLLAB_GRANT_NONCE_KEY] = nonce;
      postPatchArgs[COLLAB_GRANT_NONCE_KEY] = nonce;
    } else if (Object.hasOwn(original, COLLAB_GRANT_NONCE_KEY)) {
      // Direct overwrites merge shallowly, so explicitly invalidate the supplied nonce.
      patches[COLLAB_GRANT_NONCE_KEY] = null;
    }
    if (dispatchMayEditWorkspace(tool, original) && hookConfig(env).policy.requireAudit === true) {
      markAuditPending(input, env);
    }
    if (!Object.keys(patches).length) return {};
    return { decision: "allow", overwrite: lazy ? { Arguments: postPatchArgs } : patches };
  }

  if (!writeTools.has(name)) return {};
  const target = [args.Path, args.TargetFile, args.file_path, args.path].map(clean).find(Boolean);
  if (!target) return {};
  const absolute = canonicalPath(path.resolve(cwd, target));
  if (input.artifactDirectoryPath && relativeInside(input.artifactDirectoryPath, absolute) !== null) return {};
  const relative = input.workspacePaths?.filter(clean).map((dir) => relativeInside(dir, absolute))
    .find((rel) => Boolean(rel));
  if (!relative) return {};
  const config = hookConfig(env);
  const { policy } = config;
  const exempt = isExemptWrite(name, args, absolute, relative, policy);
  const externalGuardApplies =
    policy.auditOnly !== true &&
    policy.agyOrchestratorMode === "external-executor" &&
    Object.values(config.harnesses).some((h) => h.enabled) &&
    detectSwarmContext(input)?.role !== "worker";
  if (externalGuardApplies && !exempt) {
    return {
      decision: "deny",
      reason: redact(`AGY Orchestrator is in External Executor mode: delegate edits to ${relative} via harnesses-orchestrator_run (StartTask / StartBatch / ResumeTask) instead of editing directly. Switch AGY Orchestrator mode to Hybrid or Off in Workers Monitor -> Settings to allow direct edits.`, env, config),
    };
  }
  if (policy.requireAudit === true && !exempt) {
    markAuditPending(input, env);
  }
  return {};
}

function liveJobs(dir: string, id: string) {
  const jobs: Fields[] = [];
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith(".") || !entry.name.endsWith(".json")) continue;
      const job = readObject(path.join(dir, entry.name));
      if (job.conversation_id === id && /^[\w-]{1,64}$/.test(clean(job.job_id))) jobs.push(job);
    }
  } catch {
    // No live directory before the first worker starts.
  }
  return jobs;
}

export function handlePreInvocation(input: HookInput, env = process.env) {
  const { path: statePath, id, state: previous } = readHookState(input, env);
  if (!statePath) return {};
  const dir = path.join(dataDir(env), "live");
  const seen = new Set(Array.isArray(previous.seen) ? previous.seen : []);
  const current: string[] = [];
  const notices: string[] = [];
  for (const job of liveJobs(dir, id)) {
    const status = isLostSignal(job.status, job.server_pid) ? "lost" : clean(job.status);
    if (!["error", "lost", "done"].includes(status)) continue;
    const key = `${job.job_id}: ${status}`;
    current.push(key);
    if (!seen.has(key)) notices.push(key);
  }
  if (!notices.length && current.length === seen.size) return {};
  const result = notices.length
    ? inject(`harnesses-orchestrator workers: ${notices.join(", ")}. Use CheckTasks for results.`, env)
    : {};
  writeHookState(statePath, id, { ...previous, seen: current });
  return result;
}

const MAX_FORCED_AUDIT_BLOCKS = 2;

export function handleStop(input: HookInput, env = process.env) {
  if (input.terminationReason !== "NO_TOOL_CALL" || input.fullyIdle !== true || input.continuationActive === true) return {};
  const id = clean(input.conversationId);
  if (!id) return {};
  const jobs = liveJobs(path.join(dataDir(env), "live"), id);
  const active = jobs
    .filter((job) => (job.status === "running" || job.status === "queued") && isPidAlive(job.server_pid))
    .map((job) => job.job_id);
  if (active.length) {
    return {
      decision: "continue",
      reason: redact(`Active harnesses-orchestrator worker(s) [${active.join(", ")}] are still running for this conversation with no background waiter attached. Run the wait.mjs background command (WaitMsBeforeAsync: 500) or WaitTasks before ending the turn.`, env),
    };
  }
  const config = hookConfig(env);
  if (config.policy.requireAudit !== true || !Object.values(config.harnesses).some((h) => h.enabled)) return {};
  const { path: statePath, state } = readHookState(input, env);
  if (!statePath) return {};
  const lastEditAtMs = typeof state.auditLastEditAtMs === "number" && Number.isFinite(state.auditLastEditAtMs)
    ? state.auditLastEditAtMs
    : 0;
  if (lastEditAtMs <= 0) return {};
  const completedAudit = jobs.some((job) => {
    if (!isCompletedReadOnlyAdvisorJob(job)) return false;
    const finishedAt = Number(job.finished_at_ms ?? job.updated_at_ms ?? 0);
    return Number.isFinite(finishedAt) && finishedAt >= lastEditAtMs;
  });
  if (completedAudit) {
    const nextState: Fields = { ...state };
    delete nextState.auditLastEditAtMs;
    delete nextState.auditBlocks;
    try { writeHookState(statePath, id, nextState); } catch {}
    return {};
  }
  if (jobs.some(isActiveReadOnlyAdvisorJob)) return {};
  const blocks = typeof state.auditBlocks === "number" && Number.isFinite(state.auditBlocks) ? state.auditBlocks : 0;
  if (blocks >= MAX_FORCED_AUDIT_BLOCKS) return {};
  try {
    writeHookState(statePath, id, { ...state, auditBlocks: blocks + 1 });
  } catch {
    return {};
  }
  return {
    decision: "continue",
    reason: redact("Mandatory audit mode is ON (policy.requireAudit=true): non-exempt workspace code was modified since the last completed read-only Advisor audit. Run a read-only Advisor audit (StartTask with role='advisor', sandbox='read-only') via harnesses-orchestrator_run and address any real findings before ending the turn. Disable Require audit in Workers Monitor -> Settings to bypass.", env, config),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const handlers = new Map<string, (input: HookInput) => object>([
    ["session-start", handleSessionStart],
    ["pre-tool-use", handlePreToolUse],
    ["pre-invocation", handlePreInvocation],
    ["stop", handleStop],
  ] as const);
  try {
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    const handler = handlers.get(process.argv[2] ?? "");
    const valid = input && typeof input === "object" && !Array.isArray(input);
    process.stdout.write(JSON.stringify(valid && handler ? handler(input) : {}));
  } catch {
    process.stdout.write("{}");
  }
}
