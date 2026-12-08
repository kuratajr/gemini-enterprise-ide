import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const extensionRoot = path.resolve(__dirname, '..');
const outDir = path.join(extensionRoot, 'out');
const outfile = path.join(outDir, 'ge-hub.mjs');

fs.mkdirSync(outDir, { recursive: true });

const result = await esbuild.build({
  entryPoints: [path.join(extensionRoot, 'src', 'geHubCli.ts')],
  outfile,
  bundle: true,
  write: false,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  sourcemap: false,
  minify: false,
  logLevel: 'info',
  banner: {
    js: '#!/usr/bin/env node\nimport { createRequire as __geCreateRequire } from "node:module"; const require = __geCreateRequire(import.meta.url);',
  },
});

const bundledText = result.outputFiles[0].text.replace(/^(#!\/usr\/bin\/env node\r?\n)+/, '#!/usr/bin/env node\n');
fs.writeFileSync(outfile, bundledText, 'utf8');

if (process.platform !== 'win32') {
  fs.chmodSync(outfile, 0o755);
}

const stat = fs.statSync(outfile);
console.log(`[build-daemon] Bundled ${path.relative(extensionRoot, outfile)} (${stat.size.toLocaleString()} bytes)`);
