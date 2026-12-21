import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcEntry = path.join(__dirname, 'src', 'main.ts');
const outDir = path.join(__dirname, 'dist');
const outFile = path.join(outDir, 'server.mjs');

async function loadEsbuild() {
  const candidates = [
    path.join(__dirname, 'node_modules', 'esbuild', 'lib', 'main.js'),
    path.resolve(__dirname, '..', 'web', 'node_modules', 'esbuild', 'lib', 'main.js'),
  ];
  try {
    const mod = await import('esbuild');
    return mod.default ?? mod;
  } catch {
    // Fall through to the shared web workspace install.
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const mod = await import(pathToFileURL(candidate).href);
      return mod.default ?? mod;
    }
  }
  throw new Error(
    'Could not resolve esbuild. Install esbuild in mcp-server or keep it available at ../web/node_modules/esbuild.',
  );
}

const esbuild = await loadEsbuild();

fs.mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [srcEntry],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: ['node20'],
  packages: 'external',
  banner: {
    js: '#!/usr/bin/env node',
  },
  legalComments: 'none',
  logLevel: 'info',
});

const bundle = fs.readFileSync(outFile, 'utf8');
if (!bundle.includes('harnesses-orchestrator')) {
  throw new Error('Unexpected bundle output: server identity missing.');
}

const repoPluginBinDir = path.resolve(__dirname, '..', 'plugin', 'bin');
fs.mkdirSync(repoPluginBinDir, { recursive: true });
fs.copyFileSync(outFile, path.join(repoPluginBinDir, 'server.mjs'));

const homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir();
const pluginBinDir = path.join(
  homeDir,
  '.gemini',
  'config',
  'plugins',
  'harnesses-orchestrator',
  'bin',
);
const pluginBinFile = path.join(pluginBinDir, 'server.mjs');
const shouldCopyToInstalled = fs.existsSync(path.dirname(pluginBinDir));

if (shouldCopyToInstalled) {
  fs.mkdirSync(pluginBinDir, { recursive: true });
  fs.copyFileSync(outFile, pluginBinFile);
}

console.log(`Built ${outFile} (${Buffer.byteLength(bundle, 'utf8')} bytes)`);
console.log(`Synced to ${path.join(repoPluginBinDir, 'server.mjs')}`);
if (shouldCopyToInstalled) {
  console.log(`Copied to ${pluginBinFile}`);
}
