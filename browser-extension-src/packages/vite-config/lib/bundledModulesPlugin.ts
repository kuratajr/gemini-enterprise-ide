import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PluginOption } from 'vite';

/** Walk up to the workspace root (works both from lib/ sources and dist/lib output). */
function findRepoRoot(start: string): string {
  let current = start;
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(current, 'pnpm-workspace.yaml')) && existsSync(join(current, 'package.json'))) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return process.cwd();
}

const repoRoot = findRepoRoot(dirname(fileURLToPath(import.meta.url)));

/**
 * Tailwind's Preflight is inlined into the emitted CSS by PostCSS, so it never appears in the
 * Rollup JS module graph. The `-webkit-text-size-adjust: 100%` declaration is emitted by
 * Preflight itself (before any utility) and survives minification, so it identifies CSS that
 * actually ships Tailwind output without matching unrelated page styles.
 */
const TAILWIND_PREFLIGHT_RE = /-webkit-text-size-adjust\s*:\s*100%/i;

/** Resolve the installed package's package.json; it anchors the exact version for the notice. */
function resolveInstalledPackageJson(name: string): string | null {
  try {
    const requireFromRoot = createRequire(join(repoRoot, 'package.json'));
    return realpathSync(requireFromRoot.resolve(`${name}/package.json`));
  } catch {
    return null;
  }
}

export interface BundledModulesOptions {
  /** Output target name, e.g. `background`, `content`, `options`. */
  target: string;
  /** Repository root that receives `.turbo/bundled-modules/<target>.json`. */
  rootDir?: string;
}

/**
 * Records every real file Rollup bundled into the emitted JS chunks, plus any CSS package whose
 * output was compiled into an emitted stylesheet, so the license generator can cover transitive
 * packages and PostCSS-inlined CSS rather than just the workspace `package.json` lists.
 */
export const bundledModulesPlugin = ({ target, rootDir = repoRoot }: BundledModulesOptions): PluginOption => ({
  name: `collect-bundled-modules-${target}`,
  apply: 'build',
  // writeBundle (not generateBundle) so the bundle already contains the CSS asset Vite emits
  // for lib-mode builds such as the content script.
  writeBundle(_outputOptions, bundle) {
    const modules = new Set<string>();
    let hasTailwindCss = false;
    for (const item of Object.values(bundle)) {
      if (item.type === 'asset' && /\.css$/i.test(item.fileName)) {
        const source = typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
        if (TAILWIND_PREFLIGHT_RE.test(source)) hasTailwindCss = true;
        continue;
      }
      if (item.type !== 'chunk') continue;
      for (const id of Object.keys(item.modules)) {
        const cleanId = id.replace(/^\0+/, '').split('?')[0];
        try {
          modules.add(realpathSync(cleanId));
        } catch {
          // Virtual or already-removed module: nothing to attribute.
        }
      }
    }

    if (hasTailwindCss) {
      const tailwindPackageJson = resolveInstalledPackageJson('tailwindcss');
      if (!tailwindPackageJson) {
        throw new Error('Emitted CSS contains Tailwind Preflight but the installed tailwindcss package cannot be resolved');
      }
      modules.add(tailwindPackageJson);
    }

    const outputFile = resolve(rootDir, '.turbo', 'bundled-modules', `${target}.json`);
    mkdirSync(dirname(outputFile), { recursive: true });
    writeFileSync(outputFile, `${JSON.stringify([...modules].sort(), null, 2)}\n`);
  },
});

/** Derive `content` / `options` from a page's dist output directory. */
export const bundledModulesTargetForOutDir = (outDir: unknown): string | undefined => {
  if (typeof outDir !== 'string' || outDir.length === 0) return undefined;
  return basename(resolve(outDir));
};
