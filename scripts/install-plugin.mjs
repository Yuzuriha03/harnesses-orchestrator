import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const pluginSrc = path.join(repoRoot, 'plugin');
const serverBundle = path.join(repoRoot, 'mcp-server', 'dist', 'server.mjs');
const waitBundle = path.join(repoRoot, 'mcp-server', 'dist', 'wait.mjs');
const hookBundle = path.join(repoRoot, 'mcp-server', 'dist', 'hook.mjs');
const collabMcpBundle = path.join(repoRoot, 'mcp-server', 'dist', 'collab-mcp.mjs');
const collabPiExtBundle = path.join(repoRoot, 'mcp-server', 'dist', 'collab-pi-ext.mjs');
const uiBundle = path.join(repoRoot, 'web', 'dist', 'monitor.html');
const cardBundle = path.join(repoRoot, 'web', 'dist', 'worker-card.html');

const homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir();
const targetRoot =
  process.env.AGY_PLUGIN_DIR ||
  path.join(homeDir, '.gemini', 'config', 'plugins', 'harnesses-orchestrator');

const hooks = path.join(pluginSrc, 'hooks.json');
const skills = path.join(pluginSrc, 'skills');
if (!fs.statSync(hooks, { throwIfNoEntry: false })?.isFile()) {
  throw new Error(`Missing required plugin file: ${hooks}`);
}
if (!fs.statSync(skills, { throwIfNoEntry: false })?.isDirectory()) {
  throw new Error(`Missing required plugin directory: ${skills}`);
}

for (const required of [serverBundle, waitBundle, hookBundle, collabMcpBundle, collabPiExtBundle, uiBundle, cardBundle]) {
  if (!fs.existsSync(required)) {
    throw new Error(`Missing build artifact: ${required}. Run "npm run build" first.`);
  }
}

fs.mkdirSync(targetRoot, { recursive: true });
const destination = fs.realpathSync(targetRoot);
if (path.relative(fs.realpathSync(pluginSrc), destination) === '') {
  throw new Error('Install directory must differ from the plugin source.');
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
fs.copyFileSync(hookBundle, path.join(targetRoot, 'bin', 'hook.mjs'));
fs.copyFileSync(collabMcpBundle, path.join(targetRoot, 'bin', 'collab-mcp.mjs'));
fs.copyFileSync(collabPiExtBundle, path.join(targetRoot, 'bin', 'collab-pi-ext.mjs'));
fs.copyFileSync(uiBundle, path.join(targetRoot, 'ui', 'monitor.html'));
fs.copyFileSync(cardBundle, path.join(targetRoot, 'ui', 'worker-card.html'));

fs.copyFileSync(hooks, path.join(targetRoot, 'hooks.json'));
const targetSkills = path.join(targetRoot, 'skills');
fs.rmSync(targetSkills, { recursive: true, force: true });
fs.cpSync(skills, targetSkills, { recursive: true });

console.log(`Installed Harnesses Orchestrator plugin to: ${targetRoot}`);
