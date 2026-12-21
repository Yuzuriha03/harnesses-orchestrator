import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MONITOR_DESCRIPTION,
  MONITOR_MIME,
  MONITOR_NAME,
  MONITOR_URI,
  WORKER_CARD_DESCRIPTION,
  WORKER_CARD_NAME,
  WORKER_CARD_URI,
} from "./config.ts";

export const FALLBACK_MONITOR_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>Workers Monitor | Harnesses Orchestrator</title>
    <style>
      body {
        font-family: system-ui, -apple-system, Segoe UI, sans-serif;
        margin: 0;
        padding: 24px;
        background: #14161a;
        color: #eef1f6;
      }
      main {
        max-width: 640px;
        margin: 0 auto;
      }
      code {
        background: #232730;
        padding: 2px 6px;
        border-radius: 4px;
      }
      p {
        line-height: 1.5;
        color: #a6b0c3;
      }
    </style>
  </head>
  <body>
    <main>
      <h1>Workers Monitor</h1>
      <p>The full Workers Monitor UI asset was not found on this machine.</p>
      <p>
        Build the UI so <code>ui/monitor.html</code> exists beside this server,
        or set <code>HARNESSES_APP_HTML</code> to a custom monitor HTML file.
      </p>
      <p>Worker jobs are still available through the MCP tools.</p>
    </main>
  </body>
</html>
`;

export function defaultScriptDir(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

export interface MonitorHtmlOptions {
  env?: NodeJS.ProcessEnv;
  scriptDir?: string;
}

/**
 * Resolve the monitor HTML dynamically on every resources/read call.
 */
export function resolveMonitorHtml(options: MonitorHtmlOptions = {}): string {
  const env = options.env ?? process.env;
  const envPath = env.HARNESSES_APP_HTML?.trim();
  if (envPath) {
    try {
      return fs.readFileSync(envPath, "utf8");
    } catch {
      // fall through to next location
    }
  }

  const scriptDir = options.scriptDir ?? defaultScriptDir();
  const candidate = path.resolve(scriptDir, "..", "ui", "monitor.html");
  try {
    return fs.readFileSync(candidate, "utf8");
  } catch {
    // fall through to fallback HTML
  }

  return FALLBACK_MONITOR_HTML;
}

export const MONITOR_RESOURCE_META = {
  ui: {
    prefersBorder: false,
    csp: {
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
    },
  },
} as const;

export const CARD_RESOURCE_META = {
  ui: {
    prefersBorder: false,
    csp: {
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
    },
  },
  "com.google.antigravity/ui": {
    scrollable: false,
  },
} as const;

export function monitorResourceDescriptor(): Record<string, unknown> {
  return {
    uri: MONITOR_URI,
    name: MONITOR_NAME,
    description: MONITOR_DESCRIPTION,
    mimeType: MONITOR_MIME,
    _meta: MONITOR_RESOURCE_META,
  };
}

export const FALLBACK_WORKER_CARD_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>Worker Card | Harnesses Orchestrator</title>
    <style>
      body {
        font-family: system-ui, -apple-system, Segoe UI, sans-serif;
        margin: 0;
        padding: 8px 12px;
        background: transparent;
        color: #98a0ae;
        font-size: 13px;
      }
    </style>
  </head>
  <body>Worker Card asset (<code>ui/worker-card.html</code>) not found.</body>
</html>
`;

/**
 * Resolve the inline worker card HTML dynamically on every resources/read call.
 */
export function resolveWorkerCardHtml(options: MonitorHtmlOptions = {}): string {
  const env = options.env ?? process.env;
  const envPath = env.HARNESSES_CARD_HTML?.trim();
  if (envPath) {
    try {
      return fs.readFileSync(envPath, "utf8");
    } catch {
      // fall through to next location
    }
  }

  const scriptDir = options.scriptDir ?? defaultScriptDir();
  const candidate = path.resolve(scriptDir, "..", "ui", "worker-card.html");
  try {
    return fs.readFileSync(candidate, "utf8");
  } catch {
    // fall through to fallback HTML
  }

  return FALLBACK_WORKER_CARD_HTML;
}

export function workerCardResourceDescriptor(): Record<string, unknown> {
  return {
    uri: WORKER_CARD_URI,
    name: WORKER_CARD_NAME,
    description: WORKER_CARD_DESCRIPTION,
    mimeType: MONITOR_MIME,
    _meta: CARD_RESOURCE_META,
  };
}
