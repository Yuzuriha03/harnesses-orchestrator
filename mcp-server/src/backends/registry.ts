import type { HarnessConfig } from "../user-config.ts";
import { findPiCommand } from "./pi.ts";
import { findCodexCommand, findCodexExe } from "./codex.ts";
import { findClaudeCommand } from "./claude.ts";
import { findGeminiCommand } from "./gemini.ts";
import { findOpencodeCommand } from "./opencode.ts";
import { findDshCommand } from "./dsh.ts";
import { findCopilotCommand } from "./copilot.ts";
import { findCursorCommand } from "./cursor.ts";
import { findQwenCommand } from "./qwen.ts";
import { findKimiCommand } from "./kimi.ts";
import { findDroidCommand } from "./droid.ts";
import { findAmpCommand } from "./amp.ts";
import { findGooseCommand } from "./goose.ts";
import { findAcpCommand } from "./acp.ts";
import { findCustomCommand } from "./custom.ts";
import type { ResolvedCommand } from "./command.ts";

/**
 * Resolve a configured harness to a spawnable argv (no shell) plus the
 * discovered executable path used by health probes.
 */
export function resolveHarnessCommand(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedCommand {
  switch (harness.type) {
    case "pi": {
      const command = findPiCommand(env, harness.command);
      const resolvedPath =
        command.length > 1 ? command[command.length - 1]! : command[0]!;
      return { command, resolvedPath };
    }
    case "codex": {
      const exe = findCodexExe(env, harness.command);
      const command = findCodexCommand(env, harness.command);
      return { command, resolvedPath: exe };
    }
    case "claude": {
      const command = findClaudeCommand(env, harness);
      return {
        command,
        resolvedPath:
          command.length > 1 ? command[command.length - 1]! : command[0]!,
      };
    }
    case "gemini": {
      const command = findGeminiCommand(env, harness);
      return {
        command,
        resolvedPath:
          command.length > 1 ? command[command.length - 1]! : command[0]!,
      };
    }
    case "opencode": {
      const command = findOpencodeCommand(env, harness);
      return {
        command,
        resolvedPath:
          command.length > 1 ? command[command.length - 1]! : command[0]!,
      };
    }
    case "dsh": {
      return findDshCommand(env, harness.command);
    }
    case "copilot": {
      const command = findCopilotCommand(env, harness.command);
      return {
        command,
        resolvedPath:
          command.length > 1 ? command[command.length - 1]! : command[0]!,
      };
    }
    case "cursor": {
      const command = findCursorCommand(env, harness.command);
      return {
        command,
        resolvedPath:
          command.length > 1 ? command[command.length - 1]! : command[0]!,
      };
    }
    case "qwen": {
      const command = findQwenCommand(env, harness.command);
      return {
        command,
        resolvedPath:
          command.length > 1 ? command[command.length - 1]! : command[0]!,
      };
    }
    case "kimi": {
      const command = findKimiCommand(env, harness.command);
      return {
        command,
        resolvedPath:
          command.length > 1 ? command[command.length - 1]! : command[0]!,
      };
    }
    case "droid": {
      const command = findDroidCommand(env, harness.command);
      return {
        command,
        resolvedPath:
          command.length > 1 ? command[command.length - 1]! : command[0]!,
      };
    }
    case "amp": {
      const command = findAmpCommand(env, harness.command);
      return {
        command,
        resolvedPath:
          command.length > 1 ? command[command.length - 1]! : command[0]!,
      };
    }
    case "goose": {
      const command = findGooseCommand(env, harness.command);
      return {
        command,
        resolvedPath:
          command.length > 1 ? command[command.length - 1]! : command[0]!,
      };
    }
    case "acp": {
      const command = findAcpCommand(harness, env);
      return {
        command,
        resolvedPath:
          command.length > 1 ? command[command.length - 1]! : command[0]!,
      };
    }
    case "custom": {
      const command = findCustomCommand(harness, env);
      return {
        command,
        resolvedPath:
          command.length > 1 ? command[command.length - 1]! : command[0]!,
      };
    }
    default:
      throw new Error(`Unsupported harness type: ${String(harness.type)}`);
  }
}
