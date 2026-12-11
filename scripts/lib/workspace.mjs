// Workspace helpers shared by the release scripts. Node built-ins only.
import { execFileSync } from 'node:child_process';

/**
 * List the publishable (non-private) packages of the repo at `cwd`.
 * Uses `pnpm -r ls --depth -1 --json`, which returns every workspace project
 * (including a private root) or, in a single-package repo, the root package.
 *
 * @param {string} cwd
 * @returns {Promise<Array<{name: string, version: string, dir: string}>>}
 */
// Async although nothing in it awaits: callers `await` it and a failure reaches them as a
// rejected promise, which is part of its contract.
// oxlint-disable-next-line typescript/require-await
export async function listPublishable(cwd) {
  const out = execFileSync('pnpm', ['-r', 'ls', '--depth', '-1', '--json'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 64 * 1024 * 1024,
  });
  const projects = JSON.parse(out);
  return projects
    .filter((p) => p.private !== true && p.name && p.version)
    .map((p) => ({ name: p.name, version: p.version, dir: p.path }));
}

/**
 * Return the single version shared by all packages, or throw listing every
 * `name@version` that differs from the first package.
 *
 * @param {Array<{name: string, version: string}>} pkgs
 * @returns {string}
 */
export function lockstepVersion(pkgs) {
  if (pkgs.length === 0) throw new Error('No publishable packages found');
  const first = pkgs[0];
  const off = pkgs.filter((p) => p.version !== first.version);
  if (off.length > 0) {
    throw new Error(
      `Package versions are not in lockstep (expected ${first.name}@${first.version}); differing: ` +
        off.map((p) => `${p.name}@${p.version}`).join(', '),
    );
  }
  return first.version;
}
