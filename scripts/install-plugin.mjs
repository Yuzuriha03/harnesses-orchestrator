import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const pluginSrc = path.join(repoRoot, 'plugin');
const serverBundle = path.join(repoRoot, 'mcp-server', 'dist', 'server.mjs');
const waitBundle = path.join(repoRoot, 'mcp-server', 'dist', 'wait.mjs');
const uiBundle = path.join(repoRoot, 'web', 'dist', 'monitor.html');
const cardBundle = path.join(repoRoot, 'web', 'dist', 'worker-card.html');

const homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir();
const targetRoot =
  process.env.AGY_PLUGIN_DIR ||
  path.join(homeDir, '.gemini', 'config', 'plugins', 'harnesses-orchestrator');

for (const required of [serverBundle, waitBundle, uiBundle, cardBundle]) {
  if (!fs.existsSync(required)) {
    throw new Error(`Missing build artifact: ${required}. Run "npm run build" first.`);
  }
}

fs.mkdirSync(path.join(targetRoot, 'bin'), { recursive: true });
fs.mkdirSync(path.join(targetRoot, 'ui'), { recursive: true });
fs.mkdirSync(path.join(targetRoot, 'rules'), { recursive: true });
fs.mkdirSync(path.join(targetRoot, 'assets'), { recursive: true });

fs.copyFileSync(path.join(pluginSrc, 'plugin.json'), path.join(targetRoot, 'plugin.json'));
fs.copyFileSync(path.join(pluginSrc, 'mcp_config.json'), path.join(targetRoot, 'mcp_config.json'));
if (fs.existsSync(path.join(pluginSrc, 'README.md'))) {
  fs.copyFileSync(path.join(pluginSrc, 'README.md'), path.join(targetRoot, 'README.md'));
}
if (fs.existsSync(path.join(repoRoot, 'LICENSE'))) {
  fs.copyFileSync(path.join(repoRoot, 'LICENSE'), path.join(pluginSrc, 'LICENSE'));
  fs.copyFileSync(path.join(repoRoot, 'LICENSE'), path.join(targetRoot, 'LICENSE'));
}
fs.copyFileSync(
  path.join(pluginSrc, 'rules', 'AGENTS.md'),
  path.join(targetRoot, 'rules', 'AGENTS.md'),
);
fs.copyFileSync(
  path.join(pluginSrc, 'assets', 'logo.svg'),
  path.join(targetRoot, 'assets', 'logo.svg'),
);
fs.copyFileSync(
  path.join(pluginSrc, 'assets', 'logo-color.svg'),
  path.join(targetRoot, 'assets', 'logo-color.svg'),
);
fs.copyFileSync(serverBundle, path.join(targetRoot, 'bin', 'server.mjs'));
fs.copyFileSync(waitBundle, path.join(targetRoot, 'bin', 'wait.mjs'));
fs.copyFileSync(uiBundle, path.join(targetRoot, 'ui', 'monitor.html'));
fs.copyFileSync(cardBundle, path.join(targetRoot, 'ui', 'worker-card.html'));

console.log(`Installed Harnesses Orchestrator plugin to: ${targetRoot}`);
