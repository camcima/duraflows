# Releasing

How maintainers cut a new release of the `@duraflows/*` packages. Releases are prepared
through a pull request, tagged from `main`, and published **by CI** with npm
trusted publishing, so every version carries provenance.

There is no npm token, no 2FA prompt, no `GITHUB_TOKEN` to export and no admin
bypass: nothing is published from a laptop (apart from the one-time placeholder that
[bootstraps a brand-new package](#first-release-of-a-new-package)).

All packages are versioned and published in lockstep: `@duraflows/core`, `@duraflows/pg`,
`@duraflows/kysely` and `@duraflows/nestjs` always share one version, and the adapters'
`peerDependencies.@duraflows/core` is re-pinned to `^<version>` on every release.

## Overview

1. **Prepare (laptop, through a PR):** on a `chore/release-*` branch, `pnpm release` bumps the
   version, updates `CHANGELOG.md` and commits `chore(release): v<version>`. Open a PR and merge it.
2. **Tag (laptop, on `main`):** `pnpm release:tag` creates and pushes the annotated tag `v<version>`.
3. **Publish (CI):** the tag triggers `.github/workflows/release.yml`, whose `build` job
   verifies the tag against every package's version, builds, runs `verify:pack` and packs the
   tarballs with a read-only token; the `publish` job, the only one that can publish, publishes
   each tarball with provenance and creates the GitHub Release from the `CHANGELOG.md` section.

`main` is protected by the "Protect main" ruleset (PR required, squash only, required checks
`ci-ok` and `pr-title`), so the bump goes through a PR. The tag is the only thing pushed
directly, and tags matching `v*` can be created only by admins ("Protect release tags").

## Package setup

The workflows, hooks and `.release-it.json` call these package scripts, so every repo
defines all of them:

| Script          | Command                                                                                               | Used by                                           |
| --------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `lint`          | `tsc -p tsconfig.typecheck.json && oxlint --deny-warnings` (type check of src and tests, then oxlint) | CI, `release-it` `before:init`                    |
| `format`        | `oxfmt`                                                                                               | Contributors (rewrites files in the shared style) |
| `format:check`  | `oxfmt --check`                                                                                       | CI                                                |
| `test`          | `vitest run`                                                                                          | CI, `release-it` `before:init`                    |
| `test:coverage` | `vitest run --coverage` (plus a JUnit report)                                                         | CI (Node 22 leg, uploaded to Codecov)             |
| `build`         | `tsc --build`                                                                                         | CI, `release.yml`, `after:bump`                   |
| `verify:pack`   | `node scripts/verify-pack.mjs --attw-profile esm-only --with vitest`                                  | CI, `after:bump`                                  |
| `release`       | `release-it`                                                                                          | Prepare the release commit (phase 1)              |
| `release:tag`   | `node scripts/release-guard.mjs tag`                                                                  | Tag and push from `main` (phase 2)                |
| `prepare`       | `lefthook install`                                                                                    | `pnpm install` (git hooks)                        |

Required devDependencies: `release-it`, `@release-it/conventional-changelog`, `publint`,
`@arethetypeswrong/cli` (`verify-pack.mjs` runs `publint` and `attw`), `lefthook`,
`@commitlint/cli` and `@commitlint/config-conventional`, `oxlint`, `oxlint-tsgolint` (the
type-aware rules) and `oxfmt`, plus whatever the type check, `test` and `build` use. The three Oxc
tools are pinned exactly (no `^`), at the same versions in every library, and Dependabot moves
them together in its `oxc` group: oxfmt is pre-1.0, so even a minor release can reformat code.

Lint and format configuration:

- `.oxlint/standard.json` is the shared rule set and `.oxfmtrc.json` the shared format style.
  Both are byte-copied from the standard and checked by the drift check; never edit them here.
- `.oxlintrc.json` extends `./.oxlint/standard.json`, turns on type-aware linting
  (`options.typeAware`) and holds only this repo's `ignorePatterns` and `overrides`. Turn a rule
  off there as narrowly as possible (one file or one line), with the reason in a comment.
- Type-aware rules read each file's types from the `tsconfig.json` that governs it, so every
  linted `.ts` file (sources, tests, configs) must be included by that `tsconfig.json`. Keep
  build-only settings (`outDir`, `rootDir`, a narrower `include`) in a `tsconfig.build.json` that
  extends `tsconfig.json`.
- Repo-specific format ignores go in `.prettierignore`, which oxfmt reads.

`verify:pack` defaults to `--attw-profile node16`, which skips the `node10` resolution that
`exports`-only packages do not support. Two exceptions, each applied to **both** the script and
the "Verify packed tarballs" step of the `build` job in `release.yml` (keep them identical):

- An **ESM-only** package (no `require` condition, for example duraflows) uses
  `--attw-profile esm-only`: the `node16` profile fails it with `CJSResolvesToESM`.
- A package that ships `typesVersions` drops the flag (`node scripts/verify-pack.mjs`) in both
  places.

The duraflows packages are ESM-only, so this repo uses `--attw-profile esm-only`, plus
`--with vitest`: `@duraflows/core/testing` imports Vitest, an optional peer that the scratch
consumer would not otherwise install.

## Prerequisites

- Node.js 24 and `pnpm install` done (the `prepare` script installs the git hooks).
- Each published package has a **trusted publisher** on npmjs.com naming this repository and the
  workflow file `release.yml` (npm validates the calling workflow's filename).
- `main` is green and you are up to date: `git checkout main && git pull`.

## First release of a new package

npm only lets you add a trusted publisher to a package that already exists, so CI cannot publish
a brand-new package name. `release-guard.mjs publish` checks every package before publishing
anything and stops with "`<name>` does not exist on npm yet" instead of publishing half a
release. The package owner bootstraps each new package once, by hand:

1. Publish a placeholder version under a non-`latest` dist-tag:

   ```bash
   mkdir -p /tmp/bootstrap && cd /tmp/bootstrap
   printf '{ "name": "%s", "version": "0.0.0-bootstrap.0" }\n' "<package-name>" > package.json
   npm login
   npm publish --access public --tag bootstrap
   ```

   A package needs a `latest` tag, so npm may point `latest` at the placeholder too; the first
   stable release from CI moves it.

2. On npmjs.com, open the package's **Settings** and add a **trusted publisher**: GitHub Actions,
   owner `camcima`, this repository, workflow filename `release.yml`, no environment.
3. In the same settings, set **Publishing access** to "Require two-factor authentication and
   disallow tokens".
4. Release normally (phases 1 to 3 below). Optionally remove the placeholder tag afterwards with
   `npm dist-tag rm <package-name> bootstrap`.

In a monorepo, do this for every package that is new to npm before tagging the release.

## Choosing the version

Versions follow [SemVer](https://semver.org/), derived from the
[Conventional Commits](https://www.conventionalcommits.org/) since the last release:

| Commits since last release           | Bump      |
| ------------------------------------ | --------- |
| `fix:`                               | **patch** |
| `feat:`                              | **minor** |
| any `!` or `BREAKING CHANGE:` footer | **major** |

The version is always passed explicitly (`ignoreRecommendedBump: true`), so the semver decision
stays with the maintainer. Pre-releases use `-alpha.N`, `-beta.N` or `-rc.N`; CI publishes them
under the matching dist-tag and marks the GitHub Release as a pre-release.

Squash titles are what the changelog parses (the `pr-title` check enforces the format), so
type each PR title for what it contains.

## Phase 1: prepare the release PR

```bash
VERSION=1.2.3
git checkout main && git pull
git checkout -b chore/release-$VERSION
pnpm release $VERSION
```

`release-it` first runs `scripts/release-guard.mjs prepare`, which fails unless you are on a
`chore/release-*` branch with a clean working tree, then lint and tests. It then bumps the
version of the root and of every package (the `before:bump` hook, which also sets each
adapter's `peerDependencies.@duraflows/core` to `^$VERSION`), refreshes the lockfile
(`pnpm install --lockfile-only`), writes the `CHANGELOG.md` section, rebuilds, runs
`verify:pack` and commits `chore(release): v$VERSION`. It does **not** tag, push, publish or create a GitHub Release.

Push and open the PR (title `chore(release): v$VERSION`):

```bash
git push -u origin chore/release-$VERSION
gh pr create --base main --title "chore(release): v$VERSION" --body "Release v$VERSION"
```

Wait for CI, then squash-merge. Review the generated `CHANGELOG.md` section in the PR: it is
the text the GitHub Release will show, and you can hand-edit it before merging.

## Phase 2: tag from `main`

```bash
git checkout main && git pull
pnpm release:tag
```

`scripts/release-guard.mjs tag` fails if the tag already exists locally or on the remote, if the
working tree is dirty or if `HEAD` is not `origin/main`. Otherwise it creates and pushes `v<version>`.

## Phase 3: CI publishes

Watch the **Release** workflow run. It fails before publishing if the tag does not equal every
published package's version, or if the `CHANGELOG.md` section for the version is empty.

Verify:

```bash
for pkg in core pg kysely nestjs; do npm view @duraflows/$pkg version; done
gh release view v$VERSION
```

and check the provenance badge on each package's npm page.

## Known limitations

- **Orphaned `2.0.0`.** `@duraflows/*@2.0.0` was published to npm but never tagged. Do not
  re-publish it; releases moved forward from it.

- **Stable backports.** CI publishes every stable version as `latest` and marks its GitHub Release
  as "Latest", so a backport such as `v1.4.3` after `v2.0.0` would move both back to the 1.x line.
  Backports are out of scope for the automated flow: open an issue first, or publish the backport
  manually under an explicit dist-tag (for example `--tag v1-latest`).

- **Issue links in the changelog.** The shared `.release-it.json` cannot set
  `parserOpts.issuePrefixes` to "`#` followed by a digit": the commit parser escapes string
  prefixes, and JSON cannot hold a regular expression. Text like `#fff` in a commit body may
  therefore be linked as an issue. If that bites, use a `.release-it.cjs` with
  `parserOpts: { issuePrefixes: [/#(?=\d)/] }` in that repo.

## Troubleshooting

**The Release workflow failed before publishing.** Fix the cause (for example an empty
changelog section) on `main`, then move the tag: delete it on the remote
(`git push origin :refs/tags/v$VERSION`, admin only) **and** locally (`git tag -d v$VERSION`;
`release:tag` refuses a tag that exists locally), then run `pnpm release:tag` again.

**"`<name>` does not exist on npm yet".** The package has never been published, so it has no
trusted publisher. Bootstrap it ([First release of a new package](#first-release-of-a-new-package)),
then re-run the failed workflow; nothing was published.

**The workflow failed partway through publishing a monorepo.** Re-run the failed jobs: the
publish step skips versions that already exist on npm and publishes only the missing ones, and
the GitHub Release step skips an existing release.

**`pnpm release` refuses to start.** `release-guard.mjs prepare` requires a `chore/release-*`
branch and a clean tree. Do not run it on `main`; the ruleset would reject the push anyway.

**`release-it --dry-run` still runs the hooks.** `before:init` and `after:bump` execute, and
`after:bump` builds. Run a dry run on a throwaway branch.
