// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = join(repoRoot, 'scripts', 'licenses', 'generate-third-party-notices.mjs');
const version = JSON.parse(readFileSync(join(repoRoot, 'chrome-extension', 'package.json'), 'utf8')).version;
const manifestsDir = join(repoRoot, '.turbo', 'bundled-modules');

const normalize = (text: string) => text.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trimEnd();

const generate = () => {
  const outDir = mkdtempSync(join(tmpdir(), 'mcp-notices-'));
  execFileSync(process.execPath, [script, '--out-dir', outDir], { cwd: repoRoot, stdio: 'pipe' });
  const read = (name: string) => readFileSync(join(outDir, name), 'utf8');
  return {
    outDir,
    files: readdirSync(outDir).sort(),
    license: read('LICENSE'),
    upstream: read('LICENSE-UPSTREAM-MIT'),
    notices: read('THIRD_PARTY_NOTICES.txt'),
  };
};

/** Independent mirror of the generator's module -> package attribution. */
const packageKeyForModule = (modulePath: string): string | null => {
  if (!modulePath.includes(`${sep}node_modules${sep}`)) return null;
  let current = dirname(modulePath);
  for (let depth = 0; depth < 12; depth += 1) {
    if (current === repoRoot || current === dirname(current)) return null;
    const candidate = join(current, 'package.json');
    if (existsSync(candidate)) {
      const pkg = JSON.parse(readFileSync(candidate, 'utf8'));
      if (pkg.name && pkg.version) {
        return !pkg.name.startsWith('@extension/') ? `${pkg.name}@${pkg.version}` : null;
      }
    }
    current = dirname(current);
  }
  return null;
};

const bundledPackageKeys = (): Set<string> => {
  const keys = new Set<string>();
  for (const target of ['background', 'content', 'options']) {
    const file = join(manifestsDir, `${target}.json`);
    assert.ok(existsSync(file), `missing ${file}; run pnpm build before pnpm test:unit`);
    const modules = JSON.parse(readFileSync(file, 'utf8')) as string[];
    for (const modulePath of modules) {
      let resolved: string;
      try {
        resolved = realpathSync(modulePath);
      } catch {
        continue;
      }
      const key = packageKeyForModule(resolved);
      if (key) keys.add(key);
    }
  }
  return keys;
};

const directDependencyNames = (): Set<string> => {
  const names = new Set<string>();
  const paths = ['package.json', 'chrome-extension/package.json', 'pages/content/package.json', 'pages/options/package.json'];
  for (const entry of readdirSync(join(repoRoot, 'packages'))) {
    const candidate = join('packages', entry, 'package.json');
    if (existsSync(join(repoRoot, candidate))) paths.push(candidate);
  }
  for (const relativePath of paths) {
    const pkg = JSON.parse(readFileSync(join(repoRoot, relativePath), 'utf8'));
    for (const name of Object.keys(pkg.dependencies || {})) {
      if (!name.startsWith('@extension/')) names.add(name);
    }
  }
  return names;
};

test('generated bundle copies the root licenses and bundles notices', () => {
  const out = generate();
  try {
    assert.deepEqual(out.files, ['LICENSE', 'LICENSE-UPSTREAM-MIT', 'THIRD_PARTY_NOTICES.txt']);
    assert.equal(normalize(out.license), normalize(readFileSync(join(repoRoot, 'LICENSE'), 'utf8')));
    assert.equal(normalize(out.upstream), normalize(readFileSync(join(repoRoot, 'LICENSE-UPSTREAM-MIT'), 'utf8')));
    assert.match(out.license, /GNU GENERAL PUBLIC LICENSE/, 'LICENSE must contain the full GPL text');
    assert.match(out.license, /Version 3, 29 June 2007/, 'LICENSE must be GPL-3.0');

    assert.ok(out.notices.includes(`MCP SuperAssistant G v${version}`));
    assert.ok(out.notices.includes(`https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/tree/v${version}`));
    assert.ok(out.notices.includes(`https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/blob/v${version}/BUILD_FROM_SOURCE.md`));
    assert.ok(out.notices.includes('Saurabh Patel'));
    assert.ok(out.notices.includes('MPL-2.0'));
    assert.ok(out.notices.includes('https://github.com/mozilla/webextension-polyfill/tree/0.12.0'));
    assert.match(out.notices, /Mozilla Public License Version 2\.0/, 'notices must include the full MPL-2.0 text');
    assert.match(out.notices, /Permission is hereby granted, free of charge/, 'notices must include full MIT text');
  } finally {
    rmSync(out.outDir, { recursive: true, force: true });
  }
});

test('notices cover every bundled direct and transitive package from the build manifests', () => {
  const out = generate();
  try {
    const keys = bundledPackageKeys();
    assert.ok(keys.size >= 10, `expected a real bundled package set, saw ${keys.size}`);

    const direct = directDependencyNames();
    const nameOf = (key: string) => key.slice(0, key.lastIndexOf('@'));
    const transitive = [...keys].filter(key => !direct.has(nameOf(key)));
    assert.ok(transitive.length > 0, 'expected at least one bundled transitive package beyond package.json dependencies');

    for (const key of keys) {
      const name = nameOf(key);
      const pkgVersion = key.slice(key.lastIndexOf('@') + 1);
      const listed =
        out.notices.includes(`### ${name} ${pkgVersion}`) ||
        (out.notices.includes(`Package: ${name}`) && out.notices.includes(`Version: ${pkgVersion}`));
      assert.ok(listed, `notices missing bundled package ${key}`);
    }

    for (const key of transitive) assert.ok(out.notices.includes(nameOf(key)), `transitive ${key} missing`);
  } finally {
    rmSync(out.outDir, { recursive: true, force: true });
  }
});

test('CSS-inlined Tailwind is attributed with the installed version and verbatim license', () => {
  const out = generate();
  try {
    const installed = JSON.parse(readFileSync(join(repoRoot, 'node_modules', 'tailwindcss', 'package.json'), 'utf8')) as {
      version: string;
    };
    const key = `tailwindcss@${installed.version}`;
    assert.ok(bundledPackageKeys().has(key), `build manifests must attribute ${key} for emitted Tailwind CSS`);
    assert.ok(out.notices.includes(`### tailwindcss ${installed.version}`), `notices must list ${key}`);
    assert.ok(out.notices.includes('Copyright (c) Tailwind Labs, Inc.'), 'Tailwind copyright line missing');
    assert.ok(
      out.notices.includes(normalize(readFileSync(join(repoRoot, 'node_modules', 'tailwindcss', 'LICENSE'), 'utf8'))),
      'Tailwind license text must be reproduced verbatim',
    );
    const versions = [...out.notices.matchAll(/^### tailwindcss (\S+)$/gm)].map(match => match[1]);
    assert.deepEqual(versions, [installed.version], 'notices must list exactly the installed Tailwind version');
  } finally {
    rmSync(out.outDir, { recursive: true, force: true });
  }
});

test('unbundled build-time packages are not listed and no copyright line is synthesized', () => {
  const out = generate();
  try {
    assert.ok(!out.notices.includes('@dotenvx/dotenvx'), 'build-time-only @dotenvx/dotenvx must not be listed');

    // @cfworker/json-schema is bundled but ships no license file; its verbatim upstream MIT text
    // (recorded in upstream-licenses/sources.json) must be reproduced with the original copyright.
    const upstream = readFileSync(
      join(repoRoot, 'scripts', 'licenses', 'upstream-licenses', 'cfworker__json-schema@4.1.6.LICENSE'),
      'utf8',
    ).trim();
    assert.ok(out.notices.includes(upstream), 'bundled @cfworker/json-schema must use the verbatim upstream license');
    assert.ok(out.notices.includes('Copyright (c) 2020 Jeremy Danyow'));

    assert.doesNotMatch(out.notices, /Copyright \(c\) the .* contributors/);
    assert.doesNotMatch(out.notices, /canonical .* text from package metadata/);

    // Every copyright line in the notices must also occur in that package's own license text.
    for (const block of out.notices.split(/\n### /).slice(1)) {
      const lines = block.split('\n');
      const licenseStart = lines.findIndex(line => line.startsWith('License text ('));
      if (licenseStart < 0) continue;
      const copyright = lines
        .slice(0, licenseStart)
        .filter(line => /^ {2}Copyright\b/i.test(line))
        .map(line => line.trim());
      const license = lines.slice(licenseStart).join('\n');
      for (const line of copyright) assert.ok(license.includes(line), `synthesized copyright line: ${line}`);
    }
  } finally {
    rmSync(out.outDir, { recursive: true, force: true });
  }
});

test('notice generation is byte-for-byte deterministic and matches dist', () => {
  const first = generate();
  const second = generate();
  try {
    assert.equal(first.notices, second.notices);
    assert.equal(first.license, second.license);
    assert.equal(first.upstream, second.upstream);
    assert.equal(first.notices, readFileSync(join(repoRoot, 'dist', 'THIRD_PARTY_NOTICES.txt'), 'utf8'));
    assert.equal(first.license, readFileSync(join(repoRoot, 'dist', 'LICENSE'), 'utf8'));
    assert.equal(first.upstream, readFileSync(join(repoRoot, 'dist', 'LICENSE-UPSTREAM-MIT'), 'utf8'));
  } finally {
    rmSync(first.outDir, { recursive: true, force: true });
    rmSync(second.outDir, { recursive: true, force: true });
  }
});
