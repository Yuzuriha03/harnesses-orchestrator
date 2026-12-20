import type { HarnessConfig } from "../user-config.ts";
import { findPiCommand } from "./pi.ts";
import { findCodexCommand, findCodexExe } from "./codex.ts";
import { findClaudeCommand } from "./claude.ts";
import { findGeminiCommand } from "./gemini.ts";
import { findOpencodeCommand } from "./opencode.ts";
import { findDshCommand } from "./dsh.ts";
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
