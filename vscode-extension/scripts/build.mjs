import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const extensionRoot = path.resolve(__dirname, '..');
const outDir = path.join(extensionRoot, 'out');
const releaseDir = path.resolve(extensionRoot, '..', 'release');
const outfile = path.join(outDir, 'extension.js');

// Clean stale out/ artifacts (e.g., legacy sourcemaps or unbundled js files)
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(releaseDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(extensionRoot, 'src', 'extension.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  external: ['vscode'],
  sourcemap: false,
  minify: false,
  logLevel: 'info',
});

const stat = fs.statSync(outfile);
console.log(`[build] Bundled ${path.relative(extensionRoot, outfile)} (${stat.size.toLocaleString()} bytes)`);
