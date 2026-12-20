import path from "node:path";
import { isFile } from "../discovery.ts";
import { resolveWindowsShim } from "../process-utils.ts";

export interface ResolvedCommand {
  command: string[];
  resolvedPath: string;
  env?: Record<string, string>;
}

function candidateNames(name: string): string[] {
  if (process.platform !== "win32") return [name];
  if (/\.(exe|cmd|bat|com|ps1)$/i.test(name)) return [name];
  return [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name];
}

function pathDirs(env: NodeJS.ProcessEnv): string[] {
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  return pathValue.split(path.delimiter).filter(Boolean);
}

export function findExecutablePath(
  nameOrPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const raw = nameOrPath.trim();
  if (!raw) return null;
  const looksLikePath =
    path.isAbsolute(raw) ||
    raw.includes("/") ||
    raw.includes("\\") ||
    raw.startsWith(".");

  if (looksLikePath) {
    const resolved = path.resolve(raw);
    return isFile(resolved) ? resolved : null;
  }

  // An explicit relative file in the current working directory.
  if (isFile(path.resolve(raw))) return path.resolve(raw);

  for (const dir of pathDirs(env)) {
    for (const name of candidateNames(raw)) {
      const found = path.join(dir, name);
      if (isFile(found)) return found;
    }
  }
  return null;
}

export function resolveExecutable(
  override: string | undefined,
  defaultName: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedCommand | null {
  const requested = override?.trim() || defaultName;
  const found = findExecutablePath(requested, env);
  if (!found) return null;
  const shim = resolveWindowsShim(found, [], env);
  return {
    command: shim ?? [found],
    resolvedPath: found,
  };
}

export function resolveExecutableOrThrow(
  override: string | undefined,
  defaultName: string,
  env: NodeJS.ProcessEnv,
  label: string,
): ResolvedCommand {
  const resolved = resolveExecutable(override, defaultName, env);
  if (resolved) return resolved;
  const hint = override?.trim()
    ? `configured command '${override.trim()}' was not found`
    : `add '${defaultName}' to PATH`;
  throw new Error(
    `Could not locate ${label} CLI (${hint}). Set a command override for the harness or install the CLI.`,
  );
}
