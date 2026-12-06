#!/usr/bin/env node
// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Generates the license bundle written into the extension dist:
 *   - LICENSE               verbatim copy of the repository GPL-3.0-or-later license
 *   - LICENSE-UPSTREAM-MIT  verbatim copy of the upstream MCP SuperAssistant MIT notice
 *   - THIRD_PARTY_NOTICES.txt  deterministic notices for every package Rollup actually bundled
 *
 * The bundled package set comes from `.turbo/bundled-modules/{background,content,options}.json`,
 * written by `bundledModulesPlugin` during `turbo build`. License text is only ever taken from
 * verbatim sources: an in-package LICENSE/COPYING/NOTICE file, a full license section in the
 * package README, or a checked-in upstream license fetched from the package repository. Nothing
 * is synthesized from npm metadata.
 *
 * Usage: node scripts/licenses/generate-third-party-notices.mjs [--out-dir <dir>]
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_OUT_DIR = join(repoRoot, 'dist');
const MANIFESTS_DIR = join(repoRoot, '.turbo', 'bundled-modules');
const MANIFEST_TARGETS = ['background', 'content', 'options'];
const UPSTREAM_LICENSES_DIR = join(repoRoot, 'scripts', 'licenses', 'upstream-licenses');
const UPSTREAM_SOURCES_FILE = join(UPSTREAM_LICENSES_DIR, 'sources.json');

const outDirArgIndex = process.argv.indexOf('--out-dir');
const outDir = outDirArgIndex >= 0 && process.argv[outDirArgIndex + 1] ? resolve(process.argv[outDirArgIndex + 1]) : DEFAULT_OUT_DIR;

const readText = path => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
const trimBody = text => `${text.replace(/[ \t]+$/gm, '').trimEnd()}\n`;

const extensionPackage = JSON.parse(readText(join(repoRoot, 'chrome-extension', 'package.json')));
const version = extensionPackage.version;
if (!version) throw new Error('chrome-extension/package.json has no version');

const gplText = trimBody(readText(join(repoRoot, 'LICENSE')));
const upstreamMitText = trimBody(readText(join(repoRoot, 'LICENSE-UPSTREAM-MIT')));
const REPO_URL = 'https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G';
const tagUrl = `${REPO_URL}/tree/v${version}`;
const buildGuideUrl = `${REPO_URL}/blob/v${version}/BUILD_FROM_SOURCE.md`;

const LICENSE_FILE_RE = /^(?:licen[cs]e|copying)(?:[.\-_][^/\\]*)?$/i;
const NOTICE_FILE_RE = /^notice(?:[.\-_][^/\\]*)?$/i;
const README_FILE_RE = /^readme(?:[.\-_][^/\\]*)?$/i;
const PERMISSION_TEXT_RE =
  /(?:permission is hereby granted|permission to use, copy, modify|redistribution and use|licensed under the apache license|mozilla public license|gnu general public license|isc license|this software is provided by the copyright holders)/i;

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function sortedFiles(dir, pattern) {
  return readdirSync(dir)
    .filter(name => pattern.test(name))
    .filter(name => isFile(join(dir, name)))
    .sort((a, b) => a.localeCompare(b));
}

function licenseFiles(dir) {
  const rank = name => (/^licen[cs]e$/i.test(name) ? 0 : /^licen[cs]e\.(?:md|txt)$/i.test(name) ? 1 : /^copying$/i.test(name) ? 2 : 3);
  return sortedFiles(dir, LICENSE_FILE_RE).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function readmeLicenseText(dir) {
  for (const readme of sortedFiles(dir, README_FILE_RE)) {
    const lines = readText(join(dir, readme)).split('\n');
    let start = -1;
    let headingLevel = 0;
    for (let index = 0; index < lines.length; index += 1) {
      const heading = lines[index].match(/^(#{1,6})\s+(.*)$/);
      if (heading && /licen[cs]e/i.test(heading[2])) {
        start = index + 1;
        headingLevel = heading[1].length;
        break;
      }
    }
    if (start < 0) continue;
    let end = lines.length;
    for (let index = start; index < lines.length; index += 1) {
      const heading = lines[index].match(/^(#{1,6})\s+/);
      if (heading && heading[1].length <= headingLevel) {
        end = index;
        break;
      }
    }
    const section = lines.slice(start, end).join('\n').trim();
    if (!/copyright/i.test(section) || !PERMISSION_TEXT_RE.test(section)) continue;
    return { file: readme, text: trimBody(section) };
  }
  return null;
}

function safePackageName(name) {
  return name.replace(/^@/, '').replace(/[\\/]/g, '__');
}

function upstreamLicensePath(name, pkgVersion) {
  return join(UPSTREAM_LICENSES_DIR, `${safePackageName(name)}@${pkgVersion}.LICENSE`);
}

function readUpstreamSources() {
  if (!existsSync(UPSTREAM_SOURCES_FILE)) return {};
  return JSON.parse(readText(UPSTREAM_SOURCES_FILE));
}

function repositoryUrl(pkg) {
  const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  if (repo) {
    const cleaned = repo.replace(/^git\+/, '').replace(/^git:\/\//, 'https://').replace(/\.git$/, '');
    if (/^https?:\/\//.test(cleaned)) return cleaned;
    if (/^[\w.-]+\/[\w.-]+$/.test(cleaned)) return `https://github.com/${cleaned}`;
    if (/^github:/.test(cleaned)) return `https://github.com/${cleaned.slice(7)}`;
  }
  if (pkg.homepage) return String(pkg.homepage);
  if (pkg.bugs?.url) return String(pkg.bugs.url);
  return `https://www.npmjs.com/package/${pkg.name}`;
}

/** Only real copyright lines from the resolved verbatim text; never invented from npm metadata. */
function copyrightLines(licenseText) {
  const lines = licenseText
    .split('\n')
    .map(line => line.trim())
    .filter(line => /^copyright\b/i.test(line));
  return [...new Set(lines)];
}

function readBundledModules() {
  const missing = MANIFEST_TARGETS.filter(target => !existsSync(join(MANIFESTS_DIR, `${target}.json`)));
  if (missing.length > 0) {
    throw new Error(
      `Missing bundled-module manifest(s): ${missing.join(', ')}. Run \`pnpm build\` (turbo build) before generating notices.`,
    );
  }
  const modules = new Set();
  for (const target of MANIFEST_TARGETS) {
    const list = JSON.parse(readText(join(MANIFESTS_DIR, `${target}.json`)));
    if (!Array.isArray(list)) throw new Error(`${target}.json must be a JSON array of module paths`);
    for (const modulePath of list) modules.add(modulePath);
  }
  return modules;
}

/** Nearest enclosing package.json for a bundled module, constrained to real node_modules trees. */
function packageForModule(modulePath) {
  if (!modulePath.includes(`${sep}node_modules${sep}`)) return null;
  let current = dirname(modulePath);
  for (let depth = 0; depth < 12; depth += 1) {
    if (current === repoRoot || current === dirname(current)) return null;
    const candidate = join(current, 'package.json');
    if (existsSync(candidate)) {
      const pkg = JSON.parse(readText(candidate));
      // Some packages ship bare `{ "type": "module" }` markers in subdirectories; keep walking.
      if (pkg.name && pkg.version) return { dir: realpathSync(current), pkg };
    }
    current = dirname(current);
  }
  return null;
}

const bundledModules = readBundledModules();
const packageDirs = new Map();
for (const modulePath of bundledModules) {
  let resolvedModule;
  try {
    resolvedModule = realpathSync(modulePath);
  } catch {
    continue;
  }
  const entry = packageForModule(resolvedModule);
  if (!entry || entry.pkg.name.startsWith('@extension/')) continue;
  packageDirs.set(`${entry.pkg.name}@${entry.pkg.version}`, entry);
}

if (packageDirs.size === 0) {
  throw new Error('No bundled third-party packages found in the module manifests; refusing to emit empty notices');
}

const upstreamSources = readUpstreamSources();
const packages = [];

for (const key of [...packageDirs.keys()].sort()) {
  const { dir, pkg } = packageDirs.get(key);
  const name = pkg.name;
  const pkgVersion = pkg.version;

  const texts = [];
  const sources = [];
  const verbatimFiles = [...licenseFiles(dir), ...sortedFiles(dir, NOTICE_FILE_RE)];

  for (const file of verbatimFiles) {
    const text = trimBody(readText(join(dir, file)));
    if (texts.includes(text)) continue;
    texts.push(text);
    sources.push(`${name}@${pkgVersion}/${file}`);
  }

  if (texts.length === 0) {
    const readme = readmeLicenseText(dir);
    if (readme) {
      texts.push(readme.text);
      sources.push(`${name}@${pkgVersion}/${readme.file} (license section)`);
    }
  }

  if (texts.length === 0) {
    const upstreamFile = upstreamLicensePath(name, pkgVersion);
    if (isFile(upstreamFile)) {
      const source = upstreamSources[key];
      if (!source?.url) {
        throw new Error(
          `Upstream license ${relative(repoRoot, upstreamFile)} exists but ${relative(repoRoot, UPSTREAM_SOURCES_FILE)} has no URL for ${key}`,
        );
      }
      texts.push(trimBody(readText(upstreamFile)));
      sources.push(`upstream ${source.url}`);
    }
  }

  if (texts.length === 0) {
    throw new Error(
      `Cannot resolve verbatim license text for bundled package ${key}: no LICENSE/COPYING/NOTICE file, no full README license section, and no scripts/licenses/upstream-licenses/${safePackageName(name)}@${pkgVersion}.LICENSE`,
    );
  }

  const licenseText = texts.join('\n\n');
  process.stderr.write(`[notices] ${key}: ${sources.join('; ')}\n`);

  packages.push({
    name,
    version: pkgVersion,
    license: pkg.license || pkg.licenses?.[0]?.type || 'UNKNOWN',
    repository: repositoryUrl(pkg),
    copyright: copyrightLines(licenseText),
    text: licenseText,
  });
}

const polyfill = packages.find(pkg => pkg.name === 'webextension-polyfill');
if (!polyfill) throw new Error('webextension-polyfill is not in the bundled module set; cannot emit the MPL-2.0 notice');
if (polyfill.version !== '0.12.0') {
  throw new Error(`webextension-polyfill version changed to ${polyfill.version}; update the MPL source link and the CI checks`);
}

const rule = (char = '-', length = 78) => char.repeat(length);
const copyrightBlock = pkg => (pkg.copyright.length > 0 ? ['Copyright:', ...pkg.copyright.map(line => `  ${line}`), ''] : []);

const packageSection = pkg => {
  const lines = [
    `### ${pkg.name} ${pkg.version}`,
    '',
    `Package: ${pkg.name}`,
    `Version: ${pkg.version}`,
    `License: ${pkg.license}`,
    `Repository: ${pkg.repository}`,
    '',
    ...copyrightBlock(pkg),
    `License text (${pkg.license}):`,
    '',
    pkg.text,
  ];
  return lines.join('\n');
};

const noticeParts = [
  `MCP SuperAssistant G — Third-Party Notices`,
  '==========================================',
  '',
  `MCP SuperAssistant G v${version}`,
  'License: GNU General Public License, version 3 or later (GPL-3.0-or-later)',
  '',
  'This extension is free software: you can redistribute it and/or modify it under the terms of',
  'the GNU General Public License as published by the Free Software Foundation, either version 3',
  'of the License, or (at your option) any later version. The complete GPL-3.0 text is bundled in',
  'LICENSE next to this file.',
  '',
  'Corresponding source for this version:',
  tagUrl,
  '',
  'Build guide:',
  buildGuideUrl,
  '',
  '',
  'Upstream MCP SuperAssistant (MIT)',
  rule(),
  '',
  'This project is a community build based on MCP SuperAssistant by Saurabh Patel.',
  'The upstream MIT license is reproduced in full below and bundled as LICENSE-UPSTREAM-MIT.',
  '',
  upstreamMitText,
  '',
  '',
  'Mozilla webextension-polyfill (MPL-2.0) — Source Code Form notice',
  rule(),
  '',
  `Package: ${polyfill.name}`,
  `Version: ${polyfill.version}`,
  `Repository: ${polyfill.repository}`,
  `License: ${polyfill.license}`,
  '',
  'MPL-2.0 Section 3.2 notice: the Source Code Form of webextension-polyfill is governed by the',
  'Mozilla Public License, version 2.0. The Source Code Form is available at:',
  'https://github.com/mozilla/webextension-polyfill/tree/0.12.0',
  '',
  ...copyrightBlock(polyfill),
  'License text (MPL-2.0):',
  '',
  polyfill.text,
  '',
  '',
  'Bundled third-party packages',
  rule(),
  '',
  `The following ${packages.length} packages are bundled in this build. Each entry preserves`,
  'the copyright line(s) found in the package license text and reproduces the full license text.',
  '',
  ...packages.filter(pkg => pkg.name !== polyfill.name).map(packageSection).flatMap(section => [section, '', '']),
];

const notices = `${noticeParts.join('\n').replace(/\n{4,}/g, '\n\n\n').trimEnd()}\n`;

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'LICENSE'), gplText);
writeFileSync(join(outDir, 'LICENSE-UPSTREAM-MIT'), upstreamMitText);
writeFileSync(join(outDir, 'THIRD_PARTY_NOTICES.txt'), notices);

process.stdout.write(
  `[notices] wrote LICENSE, LICENSE-UPSTREAM-MIT, THIRD_PARTY_NOTICES.txt (${packages.length} bundled packages) to ${outDir}\n`,
);
