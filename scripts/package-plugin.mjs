import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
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
const licenseSrc = path.join(repoRoot, 'LICENSE');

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

const manifest = JSON.parse(fs.readFileSync(path.join(pluginSrc, 'plugin.json'), 'utf8'));
const version = String(manifest.version || '0.0.0');

// Ensure repo plugin/ directory itself is 100% self-contained for direct GitHub install & validation
fs.mkdirSync(path.join(pluginSrc, 'bin'), { recursive: true });
fs.mkdirSync(path.join(pluginSrc, 'ui'), { recursive: true });
fs.copyFileSync(serverBundle, path.join(pluginSrc, 'bin', 'server.mjs'));
fs.copyFileSync(waitBundle, path.join(pluginSrc, 'bin', 'wait.mjs'));
fs.copyFileSync(hookBundle, path.join(pluginSrc, 'bin', 'hook.mjs'));
fs.copyFileSync(collabMcpBundle, path.join(pluginSrc, 'bin', 'collab-mcp.mjs'));
fs.copyFileSync(collabPiExtBundle, path.join(pluginSrc, 'bin', 'collab-pi-ext.mjs'));
fs.copyFileSync(uiBundle, path.join(pluginSrc, 'ui', 'monitor.html'));
fs.copyFileSync(cardBundle, path.join(pluginSrc, 'ui', 'worker-card.html'));
if (fs.existsSync(licenseSrc)) {
  fs.copyFileSync(licenseSrc, path.join(pluginSrc, 'LICENSE'));
}

// Create clean Marketplace staging directory under dist/
const distRoot = path.join(repoRoot, 'dist');
const stageDir = path.join(distRoot, 'harnesses-orchestrator');
fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(path.join(stageDir, 'bin'), { recursive: true });
fs.mkdirSync(path.join(stageDir, 'ui'), { recursive: true });
fs.mkdirSync(path.join(stageDir, 'rules'), { recursive: true });
fs.mkdirSync(path.join(stageDir, 'assets'), { recursive: true });

const filesToCopy = [
  ['plugin.json', 'plugin.json'],
  ['mcp_config.json', 'mcp_config.json'],
  ['README.md', 'README.md'],
  ['LICENSE', 'LICENSE'],
  ['rules/AGENTS.md', 'rules/AGENTS.md'],
  ['assets/logo.svg', 'assets/logo.svg'],
  ['assets/logo-color.svg', 'assets/logo-color.svg'],
  ['bin/server.mjs', 'bin/server.mjs'],
  ['bin/wait.mjs', 'bin/wait.mjs'],
  ['bin/hook.mjs', 'bin/hook.mjs'],
  ['bin/collab-mcp.mjs', 'bin/collab-mcp.mjs'],
  ['bin/collab-pi-ext.mjs', 'bin/collab-pi-ext.mjs'],
  ['ui/monitor.html', 'ui/monitor.html'],
  ['ui/worker-card.html', 'ui/worker-card.html'],
];

for (const [srcRel, dstRel] of filesToCopy) {
  const from = path.join(pluginSrc, srcRel);
  const to = path.join(stageDir, dstRel);
  if (!fs.existsSync(from)) {
    throw new Error(`Missing required plugin file: ${from}`);
  }
  fs.copyFileSync(from, to);
}

fs.copyFileSync(hooks, path.join(stageDir, 'hooks.json'));
const targetSkills = path.join(stageDir, 'skills');
fs.cpSync(skills, targetSkills, { recursive: true });

// Create Marketplace-ready .zip archive
const zipPath = path.join(distRoot, `harnesses-orchestrator-v${version}.zip`);
fs.rmSync(zipPath, { force: true });

let zipped = false;
if (process.platform === 'win32') {
  try {
    const psScript = `Compress-Archive -Path '${stageDir.replace(/'/g, "''")}\\*' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`;
    execFileSync('pwsh', ['-NoProfile', '-Command', psScript], { stdio: 'inherit' });
    zipped = true;
  } catch {
    try {
      const psScript = `Compress-Archive -Path '${stageDir.replace(/'/g, "''")}\\*' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`;
      execFileSync('powershell', ['-NoProfile', '-Command', psScript], { stdio: 'inherit' });
      zipped = true;
    } catch {
      zipped = false;
    }
  }
} else {
  try {
    execFileSync('zip', ['-r', '-q', zipPath, '.'], { cwd: stageDir, stdio: 'inherit' });
    zipped = true;
  } catch {
    zipped = false;
  }
}

console.log(`Packaged self-contained plugin directory: ${stageDir}`);
if (zipped && fs.existsSync(zipPath)) {
  const stat = fs.statSync(zipPath);
  console.log(`Packaged Marketplace archive: ${zipPath} (${stat.size} bytes)`);
} else {
  throw new Error(
    `Failed to create Marketplace .zip archive at ${zipPath}. Ensure 'zip' on POSIX or PowerShell Compress-Archive on Windows is available.`,
  );
}
