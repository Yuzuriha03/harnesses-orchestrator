import type { ChildProcess } from "node:child_process";
import type {
  Backend,
  BidirectionalProtocol,
  BidirectionalSpec,
  LiveTurnHandle,
  PreparedRun,
  RunOutcome,
  SandboxMode,
  StreamSink,
} from "../types.ts";

export interface BidirectionalJobTarget extends StreamSink {
  readonly job_id: string;
  status: string;
  cancelled: boolean;
  readonly cancelSignal: AbortSignal;
  session_id: string | null;
  final_output: string | null;
  error: string | null;
  setChild(child: ChildProcess | null): void;
  setLiveTurnHandle?(handle: LiveTurnHandle | null): void;
}

export type BidirectionalTurnResult =
  | {
      kind: "completed";
      outcome: RunOutcome;
    }
  | {
      kind: "fallback_oneshot";
      reason: string;
    };

export interface LiveSessionPoolLike {
  readonly size: number;
  evict(harnessId: string, sessionId: string | null | undefined): Promise<void>;
  evictBySessionId(sessionId: string | null | undefined): Promise<void>;
  closeAll(timeoutMs?: number): Promise<void>;
}

export interface RunBidirectionalTurnOptions {
  job: BidirectionalJobTarget;
  prep: PreparedRun;
  spec: BidirectionalSpec;
  env: NodeJS.ProcessEnv;
  sessionPool?: LiveSessionPoolLike | null;
  preserveSessionOnAbort?: () => boolean;
  authorizeAttempt?: (prep: PreparedRun) => string | null;
}

export interface DetectedBidirectionalCapability {
  alternateAcpArgs?: string[];
  protocol: BidirectionalProtocol;
  /** Extra CLI flags/subcommands to start the bidirectional server mode. */
  modeArgs: string[];
  /** Optional protocol-specific feature flags detected from the binary. */
  features?: {
    claudeReplayUserMessages?: boolean;
    claudePermissionPromptsHost?: boolean;
    claudePermissionPromptTool?: boolean;
  };
}

export interface ProbeBidirectionalOptions {
  backend: Backend;
  command: readonly string[];
  resolvedPath?: string;
  sandbox?: SandboxMode;
  env?: NodeJS.ProcessEnv;
  transportPreference?: "auto" | "bidirectional" | "oneshot";
}
