import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(__dirname, 'src');
const outDir = path.join(__dirname, 'dist');
const repoPluginUiDir = path.resolve(__dirname, '..', 'plugin', 'ui');
const pluginUiDir = path.join(
  process.env.USERPROFILE || process.env.HOME || '',
  '.gemini',
  'config',
  'plugins',
  'harnesses-orchestrator',
  'ui',
);

const bundles = [
  { entry: 'app.ts', css: 'styles.css', template: 'template.html', output: 'monitor.html' },
  { entry: 'card.ts', css: 'card.css', template: 'card.html', output: 'worker-card.html' },
];

fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(repoPluginUiDir, { recursive: true });
const shouldCopyToPlugin = Boolean(pluginUiDir && fs.existsSync(path.dirname(pluginUiDir)));
if (shouldCopyToPlugin) {
  fs.mkdirSync(pluginUiDir, { recursive: true });
}

for (const item of bundles) {
  const bundled = await esbuild.build({
    entryPoints: [path.join(srcDir, item.entry)],
    bundle: true,
    format: 'esm',
    target: ['es2022'],
    minify: true,
    write: false,
    legalComments: 'none',
  });

  const jsCode = bundled.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
  const cssCode = fs.readFileSync(path.join(srcDir, item.css), 'utf8');
  const template = fs.readFileSync(path.join(srcDir, item.template), 'utf8');

  const html = template
    .replace('/*__INLINE_CSS__*/', () => cssCode)
    .replace('/*__INLINE_JS__*/', () => jsCode);

  const distFile = path.join(outDir, item.output);
  fs.writeFileSync(distFile, html, 'utf8');
  fs.writeFileSync(path.join(repoPluginUiDir, item.output), html, 'utf8');

  if (shouldCopyToPlugin) {
    fs.writeFileSync(path.join(pluginUiDir, item.output), html, 'utf8');
  }

  console.log(`Built ${distFile} (${Buffer.byteLength(html, 'utf8')} bytes)`);
}
