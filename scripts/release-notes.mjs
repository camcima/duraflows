#!/usr/bin/env node
// Prints the CHANGELOG.md section for one version (without its heading),
// followed by a "Full changelog" compare link when it can be derived.
// Exits 1 when the section is missing or blank, so a release stops before
// anything is published. Node built-ins only.
//
// usage: node scripts/release-notes.mjs <version> [changelog-path]
import { readFileSync } from 'node:fs';

const SEMVER_AT_START = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/;

// Heading forms: "## [1.2.0](compare-url) (date)", "## [1.2.0] - date", "## 1.2.0 (date)".
function headingVersion(line) {
  if (!line.startsWith('## ')) return null;
  const rest = line.slice(3).trim();
  const match = SEMVER_AT_START.exec(rest.startsWith('[') ? rest.slice(1) : rest);
  return match ? match[1] : null;
}

function repoUrl(pkg) {
  const raw = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  if (!raw) return null;
  const match =
    /^(?:github:)?(?:(?:git\+)?(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com[/:]|git@github\.com:)?([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(
      raw.trim(),
    );
  return match ? `https://github.com/${match[1]}/${match[2]}` : null;
}

function readRepo() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return repoUrl(pkg);
  } catch {
    return null;
  }
}

function main() {
  const [rawVersion, changelogPath] = process.argv.slice(2);
  if (!rawVersion)
    throw new Error('usage: node scripts/release-notes.mjs <version> [changelog-path]');
  const version = rawVersion.replace(/^v/, '');

  const source = changelogPath ?? new URL('../CHANGELOG.md', import.meta.url);
  const lines = readFileSync(source, 'utf8').split(/\r?\n/);

  const start = lines.findIndex((line) => headingVersion(line) === version);
  if (start === -1) throw new Error(`CHANGELOG.md has no section for version ${version}`);
  let end = lines.findIndex((line, i) => i > start && line.startsWith('## '));
  if (end === -1) end = lines.length;

  const body = lines
    .slice(start + 1, end)
    .join('\n')
    .trim();
  if (!body || body.split('\n').every((l) => !l.trim() || l.startsWith('#')))
    throw new Error(`CHANGELOG.md section for version ${version} is empty`);

  const previous = end < lines.length ? headingVersion(lines[end]) : null;
  const repo = readRepo();
  const out = [body];
  if (repo && previous) {
    out.push(`**Full changelog:** ${repo}/compare/v${previous}...v${version}`);
  }
  console.log(out.join('\n\n'));
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
