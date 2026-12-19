import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(__dirname, 'src');
const outDir = path.join(__dirname, 'dist');
const pluginUiDir = path.join(
  process.env.USERPROFILE || process.env.HOME || '',
  '.gemini',
  'config',
  'plugins',
  'harnesses-orchestrator',
  'ui',
);

const bundled = await esbuild.build({
  entryPoints: [path.join(srcDir, 'app.ts')],
  bundle: true,
  format: 'esm',
  target: ['es2022'],
  minify: true,
  write: false,
  legalComments: 'none',
});

const jsCode = bundled.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
const cssCode = fs.readFileSync(path.join(srcDir, 'styles.css'), 'utf8');
const template = fs.readFileSync(path.join(srcDir, 'template.html'), 'utf8');

const html = template
  .replace('/*__INLINE_CSS__*/', () => cssCode)
  .replace('/*__INLINE_JS__*/', () => jsCode);

fs.mkdirSync(outDir, { recursive: true });
const distFile = path.join(outDir, 'monitor.html');
fs.writeFileSync(distFile, html, 'utf8');

if (pluginUiDir && fs.existsSync(path.dirname(pluginUiDir))) {
  fs.mkdirSync(pluginUiDir, { recursive: true });
  fs.writeFileSync(path.join(pluginUiDir, 'monitor.html'), html, 'utf8');
}

console.log(`Built ${distFile} (${Buffer.byteLength(html, 'utf8')} bytes)`);
