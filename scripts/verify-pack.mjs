#!/usr/bin/env node
// Packed-tarball verification: packs every publishable package, installs the
// tarballs into a scratch consumer, checks that workspace siblings resolve to
// the packed tarballs, require()/import()s each export subpath, then runs
// publint and attw. Node built-ins only. Errors go to stderr, exit 1.
//
// Usage: node scripts/verify-pack.mjs [--attw-profile strict|node16|esm-only]
//                                     [--skip-attw] [--with <pkg>]...
//
// attw `strict` also checks node10 resolution; packages with subpath exports need
// `typesVersions` for that, otherwise use `--attw-profile node16`.
//
// publint and attw are resolved as commands on PATH after prepending
// <cwd>/node_modules/.bin, so they must be devDependencies of the repo.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { listPublishable } from './lib/workspace.mjs';

const LOAD_TIMEOUT_MS = 60_000;
// The consumer resolves dependencies and --with peers from the registry. Keep the
// same 7-day release-age cooldown as pnpm's minimumReleaseAge (10080 minutes).
const RELEASE_AGE_MS = 7 * 86_400_000;
const PROFILES = ['strict', 'node16', 'esm-only'];
const cwd = process.cwd();
const env = {
  ...process.env,
  PATH: `${join(cwd, 'node_modules', '.bin')}${delimiter}${process.env.PATH ?? ''}`,
};

function fail(message) {
  process.stderr.write(`verify-pack: ${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { profile: 'strict', skipAttw: false, with: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--skip-attw') opts.skipAttw = true;
    else if (arg === '--attw-profile' || arg === '--with') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) fail(`${arg} requires a value`);
      if (arg === '--with') opts.with.push(value);
      else if (PROFILES.includes(value)) opts.profile = value;
      else fail(`--attw-profile must be one of ${PROFILES.join(', ')} (got "${value}")`);
    } else fail(`Unknown argument "${arg}"`);
  }
  return opts;
}

function run(cmd, args, options = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024, ...options });
}

function output(r) {
  return `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? String(r.error) : ''}`.trim();
}

function indent(text) {
  return text
    .split('\n')
    .map((l) => `      ${l}`)
    .join('\n');
}

/** Does any nested key of a condition object equal `key`? */
function hasCondition(value, key) {
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(([k, v]) => k === key || hasCondition(v, key));
}

/**
 * Work out which subpaths to load and how.
 * Returns [{ subpath, require, import }]. Skips `./package.json` and patterns.
 */
function planExports(pkg) {
  let exp = pkg.exports;
  if (exp === undefined) exp = pkg.main ? { '.': pkg.main } : { '.': './index.js' };
  if (typeof exp === 'string' || Array.isArray(exp)) exp = { '.': exp };
  // Conditions object (no subpath keys) is sugar for ".".
  if (!Object.keys(exp).some((k) => k.startsWith('.'))) exp = { '.': exp };

  const isModule = pkg.type === 'module';
  const plan = [];
  for (const [subpath, target] of Object.entries(exp)) {
    if (subpath === './package.json' || subpath.includes('*')) continue;
    const hasRequire = hasCondition(target, 'require');
    const hasImport = hasCondition(target, 'import');
    if (hasRequire || hasImport) {
      plan.push({ subpath, require: hasRequire, import: hasImport });
    } else {
      // Flat export: always importable; requirable unless the package is ESM.
      plan.push({ subpath, require: !isModule, import: true });
    }
  }
  return plan;
}

function specifier(name, subpath) {
  return subpath === '.' ? name : `${name}/${subpath.slice(2)}`;
}

function firstLine(text) {
  return text.split('\n').find((l) => l.trim() !== '') ?? '';
}

function load(consumer, kind, spec) {
  const args =
    kind === 'require'
      ? ['-e', 'require(process.argv[1])', spec]
      : ['--input-type=module', '-e', 'await import(process.argv[1])', spec];
  return run('node', args, { cwd: consumer, timeout: LOAD_TIMEOUT_MS });
}

function checkPackage(pkgInfo, consumer, tool) {
  const failures = [];
  const lines = [`== ${pkgInfo.name}@${pkgInfo.version}`];
  const installed = JSON.parse(
    readFileSync(join(consumer, 'node_modules', pkgInfo.name, 'package.json'), 'utf8'),
  );

  for (const entry of planExports(installed)) {
    const spec = specifier(pkgInfo.name, entry.subpath);
    for (const kind of ['require', 'import']) {
      if (!entry[kind]) continue;
      const r = load(consumer, kind, spec);
      if (r.status === 0) lines.push(`  ${kind} ${spec} ... ok`);
      else {
        const timedOut = r.error?.code === 'ETIMEDOUT';
        const reason = timedOut
          ? `timed out after ${LOAD_TIMEOUT_MS / 1000}s (does the module keep a handle open at load?)`
          : firstLine(
              output(r)
                .split('\n')
                .filter((l) => /Error/.test(l))
                .join('\n') || output(r),
            );
        lines.push(`  ${kind} ${spec} ... FAIL`, indent(reason));
        failures.push(`${pkgInfo.name} ${kind} ${entry.subpath}: ${reason}`);
      }
    }
  }

  const publint = run('publint', [pkgInfo.dir], { cwd });
  if (publint.status === 0) lines.push('  publint ... ok');
  else {
    lines.push('  publint ... FAIL', indent(output(publint)));
    failures.push(`${pkgInfo.name} publint failed`);
  }

  if (tool.skipAttw) lines.push('  attw ... skipped');
  else {
    const attw = run('attw', ['--pack', pkgInfo.dir, '--profile', tool.profile], { cwd });
    if (attw.status === 0) lines.push(`  attw (${tool.profile}) ... ok`);
    else {
      lines.push(`  attw (${tool.profile}) ... FAIL`, indent(output(attw)));
      failures.push(`${pkgInfo.name} attw (${tool.profile}) failed`);
    }
  }

  process.stdout.write(lines.join('\n') + '\n');
  return failures;
}

/**
 * In a multi-package repo, each package must see the packed tarball of every
 * sibling it depends on. A range the packed sibling does not satisfy would make
 * npm fetch another copy from the registry, and the import checks would then
 * pass against code that is not being released.
 */
function checkSiblings(pkgs, consumer) {
  const packed = new Map(pkgs.map((p) => [p.name, p.version]));
  const readVersion = (file) => {
    try {
      return JSON.parse(readFileSync(file, 'utf8')).version;
    } catch {
      return undefined;
    }
  };
  const failures = [];
  for (const pkg of pkgs) {
    const base = join(consumer, 'node_modules', pkg.name);
    const manifest = JSON.parse(readFileSync(join(base, 'package.json'), 'utf8'));
    const deps = {
      ...manifest.peerDependencies,
      ...manifest.optionalDependencies,
      ...manifest.dependencies,
    };
    for (const sib of Object.keys(deps).filter((d) => packed.has(d))) {
      const version =
        readVersion(join(base, 'node_modules', sib, 'package.json')) ??
        readVersion(join(consumer, 'node_modules', sib, 'package.json'));
      if (version === packed.get(sib)) {
        process.stdout.write(`${pkg.name} -> ${sib}@${version} (packed)\n`);
      } else {
        failures.push(
          `${pkg.name} resolves ${sib}@${version ?? 'nothing'}, not the packed ${sib}@${packed.get(sib)}`,
        );
      }
    }
  }
  return failures;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkgs = await listPublishable(cwd);
  if (pkgs.length === 0) throw new Error('No publishable packages found');

  const tmp = mkdtempSync(join(tmpdir(), 'verify-pack-'));
  try {
    const tarballs = [];
    for (const [i, pkg] of pkgs.entries()) {
      const dest = join(tmp, 'tarballs', String(i));
      mkdirSync(dest, { recursive: true });
      const r = run('pnpm', ['pack', '--pack-destination', dest], { cwd: pkg.dir });
      const files = readdirSync(dest).filter((f) => f.endsWith('.tgz'));
      if (r.status !== 0 || files.length !== 1)
        throw new Error(`pnpm pack failed for ${pkg.name}\n${output(r)}`);
      tarballs.push(join(dest, files[0]));
    }

    const consumer = join(tmp, 'consumer');
    mkdirSync(consumer);
    writeFileSync(
      join(consumer, 'package.json'),
      JSON.stringify({ name: 'verify-pack-consumer', private: true }),
    );
    const install = run(
      'npm',
      [
        'install',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        `--before=${new Date(Date.now() - RELEASE_AGE_MS).toISOString()}`,
        ...tarballs,
        ...opts.with,
      ],
      { cwd: consumer },
    );
    if (install.status !== 0)
      throw new Error(`npm install of packed tarballs failed\n${output(install)}`);

    if (opts.with.length > 0)
      process.stdout.write(`consumer installed with: ${opts.with.join(', ')}\n`);
    const failures = checkSiblings(pkgs, consumer);
    failures.push(
      ...pkgs.flatMap((pkg) => {
        try {
          return checkPackage(pkg, consumer, opts);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          process.stdout.write(`== ${pkg.name}@${pkg.version}\n  ERROR ${message}\n`);
          return [`${pkg.name}: ${message}`];
        }
      }),
    );
    if (failures.length > 0) {
      process.stderr.write(`verify-pack: ${failures.length} check(s) failed:\n`);
      for (const f of failures) process.stderr.write(`  - ${f}\n`);
      process.exitCode = 1;
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
