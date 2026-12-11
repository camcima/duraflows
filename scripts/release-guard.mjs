#!/usr/bin/env node
// Release guard: branch/tag/version/dist-tag checks for the release workflows.
// Node built-ins only. Errors go to stderr with exit code 1.
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { listPublishable, lockstepVersion } from './lib/workspace.mjs';

class GuardError extends Error {}

const cwd = process.cwd();

function git(...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function assertCleanTree() {
  if (git('status', '--porcelain') !== '') {
    throw new GuardError('Working tree is not clean; commit or stash changes first.');
  }
}

function prepare() {
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  if (!branch.startsWith('chore/release-')) {
    throw new GuardError(`Branch "${branch}" does not match ^chore/release-`);
  }
  assertCleanTree();
}

async function tag(args) {
  const dryRun = args.includes('--dry-run');
  assertCleanTree();
  const version = lockstepVersion(await listPublishable(cwd));
  const name = `v${version}`;

  git('fetch', 'origin', 'main');
  const head = git('rev-parse', 'HEAD');
  const main = git('rev-parse', 'refs/remotes/origin/main');
  if (head !== main) {
    throw new GuardError(
      `HEAD (${head.slice(0, 7)}) does not equal origin/main (${main.slice(0, 7)}).`,
    );
  }
  if (git('tag', '-l', name) !== '') {
    throw new GuardError(`Tag ${name} already exists locally.`);
  }
  if (git('ls-remote', '--tags', 'origin', `refs/tags/${name}`) !== '') {
    throw new GuardError(`Tag ${name} already exists on origin.`);
  }

  if (dryRun) {
    console.log(`git tag -a ${name} -m ${name}`);
    console.log(`git push origin ${name}`);
    return;
  }
  git('tag', '-a', name, '-m', name);
  try {
    git('push', 'origin', name);
  } catch (err) {
    try {
      git('tag', '-d', name);
    } catch {
      // best effort; report the push failure below
    }
    throw err;
  }
  console.log(`Created and pushed ${name}`);
}

async function verifyTag(args) {
  const [given] = args;
  if (!given) throw new GuardError('Usage: release-guard.mjs verify-tag <tag>');
  const pkgs = await listPublishable(cwd);
  if (pkgs.length === 0) throw new GuardError('No publishable packages found');
  const bad = pkgs.filter((p) => given !== `v${p.version}`);
  if (bad.length > 0) {
    throw new GuardError(
      `Tag ${given} does not match package versions: ${bad.map((p) => `${p.name}@${p.version}`).join(', ')}`,
    );
  }
}

const SEMVER = /^\d+\.\d+\.\d+(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function distTag(args) {
  const [raw] = args;
  if (!raw) throw new GuardError('Usage: release-guard.mjs dist-tag <version>');
  const version = raw.split('+')[0];
  const match = SEMVER.exec(version);
  if (!match) throw new GuardError(`"${raw}" is not a valid semver version`);
  if (match[1] === undefined) {
    console.log('latest');
    return;
  }
  const id = match[1].split('.')[0];
  console.log(/^\d+$/.test(id) || id === 'latest' ? 'next' : id);
}

async function packages() {
  console.log(JSON.stringify(await listPublishable(cwd), null, 2));
}

function tarballManifest(file) {
  const raw = execFileSync('tar', ['-xOzf', file, 'package/package.json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const { name, version } = JSON.parse(raw);
  if (!name || !version)
    throw new GuardError(`${file} has no name/version in package/package.json`);
  return { name, version };
}

// Runs `npm view <spec> <field>`: the trimmed output, or null on E404
// (definitively not on npm); any other failure throws.
function npmView(spec, field) {
  try {
    return execFileSync('npm', ['view', spec, field], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    const stderr = err.stderr?.toString() ?? '';
    if (/E404|404 Not Found/i.test(stderr)) return null;
    throw new Error(stderr.trim().split('\n')[0] || err.message, { cause: err });
  }
}

// true = on npm, false = definitively not there (E404); anything else throws.
function isPublished(name, version) {
  return npmView(`${name}@${version}`, 'version') === version;
}

// false only when the package has never been published (E404); throws otherwise.
function packageExists(name) {
  return npmView(name, 'name') !== null;
}

// Idempotent: versions already on npm are skipped, so a re-run after a partial
// failure publishes only what is missing. Every tarball is attempted.
// Trusted publishers can only be configured on a package that already exists,
// so if any package has never been published nothing is published at all.
function publish(args) {
  const tagAt = args.indexOf('--tag');
  const distTag = tagAt === -1 ? undefined : args[tagAt + 1];
  const dir = args.find((a, i) => !a.startsWith('--') && i !== tagAt + 1);
  if (!dir || !distTag || distTag.startsWith('--')) {
    throw new GuardError('Usage: release-guard.mjs publish <dir> --tag <dist-tag>');
  }
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.tgz'))
    .sort();
  if (files.length === 0) throw new GuardError(`No .tgz files found in ${dir}`);

  const failed = [];
  const tarballs = [];
  for (const file of files) {
    const path = join(dir, file);
    try {
      tarballs.push({ path, ...tarballManifest(path) });
    } catch (err) {
      console.error(`release-guard: cannot read ${file}: ${err.message.split('\n')[0]}`);
      failed.push(file);
    }
  }

  // Preflight: every package must already exist on npm.
  const missing = [];
  const unchecked = new Set();
  for (const name of new Set(tarballs.map((t) => t.name))) {
    try {
      if (!packageExists(name)) missing.push(name);
    } catch (err) {
      console.error(`release-guard: could not check whether ${name} exists on npm: ${err.message}`);
      unchecked.add(name);
    }
  }
  if (missing.length > 0) {
    for (const name of missing) {
      console.error(
        `release-guard: ${name} does not exist on npm yet; trusted publishing needs a one-time bootstrap — see RELEASING.md`,
      );
    }
    throw new GuardError(`Nothing published; bootstrap first: ${missing.join(', ')}`);
  }

  for (const { path, name, version } of tarballs) {
    if (unchecked.has(name)) {
      failed.push(`${name}@${version}`);
      continue;
    }
    try {
      if (isPublished(name, version)) {
        console.log(`skip ${name}@${version} (already published)`);
        continue;
      }
    } catch (err) {
      console.error(
        `release-guard: could not check whether ${name}@${version} is published: ${err.message}`,
      );
      failed.push(`${name}@${version}`);
      continue;
    }
    try {
      execFileSync('npm', ['publish', path, '--access', 'public', '--tag', distTag], {
        stdio: 'inherit',
      });
      console.log(`published ${name}@${version}`);
    } catch {
      console.error(`release-guard: failed to publish ${name}@${version}`);
      failed.push(`${name}@${version}`);
    }
  }
  if (failed.length > 0) throw new GuardError(`Publish failed for: ${failed.join(', ')}`);
}

const MODES = {
  prepare,
  tag,
  'verify-tag': verifyTag,
  'dist-tag': distTag,
  packages,
  publish,
};

const [mode, ...rest] = process.argv.slice(2);
try {
  const run = MODES[mode];
  if (!run)
    throw new GuardError(`Usage: release-guard.mjs <${Object.keys(MODES).join('|')}> [args]`);
  await run(rest);
} catch (err) {
  const detail =
    err instanceof GuardError ? err.message : err.stderr?.toString().trim() || err.message;
  console.error(`release-guard: ${detail}`);
  process.exit(1);
}
