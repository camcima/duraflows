# Contributing to duraflows

Thanks for your interest in contributing! This document covers the basics.

## Prerequisites

- Node.js 22.12+ or 24 for development, tests and builds; CI covers 22 and 24
- Node.js 24 to cut a release
- pnpm (the version is pinned by `packageManager`; use [Corepack](https://nodejs.org/api/corepack.html) or `npm i -g pnpm`)
- On Windows, use [WSL](https://learn.microsoft.com/windows/wsl/): the release scripts spawn
  `pnpm` and `npm` without a shell, and the git hooks run multi-line `sh` commands
- Docker or another PostgreSQL 13+ instance, only for the adapter integration tests
  (see [Integration tests](#integration-tests))

## Setup

```bash
git clone https://github.com/camcima/duraflows.git
cd duraflows
pnpm install
```

`pnpm install` also installs the git hooks (`prepare` runs `lefthook install`).

## Development workflow

```bash
pnpm test              # run the tests
pnpm run test:watch    # watch mode
pnpm run lint          # type check (src and tests, tsconfig.typecheck.json), then oxlint
pnpm run format        # format with oxfmt
pnpm run format:check  # check formatting without writing
pnpm run build         # build every package (tsc --build)
pnpm run verify:pack   # pack the tarballs and check them as a consumer would
```

CI and the release tooling rely on these scripts plus `test:coverage`, `release`, `release:tag`
and `prepare`; [RELEASING.md](./RELEASING.md#package-setup) lists all of them and the
devDependencies they need.

## Git hooks

[Lefthook](https://github.com/evilmartians/lefthook) runs these checks:

- **pre-commit** (in parallel): `oxlint --deny-warnings` and `oxfmt --check` on staged files, plus
  `gitleaks git --pre-commit --staged --redact` when [gitleaks](https://github.com/gitleaks/gitleaks) is installed
- **commit-msg**: commitlint validates the message against Conventional Commits
- **pre-push**: gitleaks over the commits being pushed (`@{u}..HEAD`, or `origin/main..HEAD` on a
  branch with no upstream), when installed

Install gitleaks if you can; CI scanning does not replace catching a secret before it is pushed.

## Lint and format

[oxlint](https://oxc.rs/docs/guide/usage/linter) lints with the shared rule set in
`.oxlint/standard.json`, including type-aware rules, and
[oxfmt](https://oxc.rs/docs/guide/usage/formatter) formats in the shared style from
`.oxfmtrc.json`. Both files are copied from the camcima library standard, so change neither here.
Repo-specific lint settings go in `.oxlintrc.json`: turn a rule off only as narrowly as possible,
with the reason in a comment. Format ignores go in `.prettierignore`.

## Conventional Commits

Commit messages and **pull request titles** must follow
[Conventional Commits](https://www.conventionalcommits.org/). Pull requests are squash-merged and
the squash title is what feeds `CHANGELOG.md`, so the `pr-title` check enforces it.

```
<type>[optional scope]: <description>

[optional body]

[optional footer(s)]
```

Common types: `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`, `build`, `ci`, `perf`.
`feat`, `fix`, `perf`, `revert`, `docs` and `refactor` appear in the changelog; the rest are hidden.
Type the title for what the change contains: a `fix:` that also adds public API undersells the release.

## Making changes

1. Create a feature branch from `main`.
2. Make your changes, with tests for any new or changed behavior.
3. Make sure `pnpm test`, `pnpm run lint` and `pnpm run format:check` pass.
4. Update the documentation if the public API changes.
5. Open a pull request. CI must pass (`ci-ok` is the required check, plus `pr-title`).

## Project structure

This is a monorepo with four packages, released in lockstep:

| Package             | Path                        | Description                             |
| ------------------- | --------------------------- | --------------------------------------- |
| `@duraflows/core`   | `packages/duraflows-core`   | Framework-agnostic runtime and types    |
| `@duraflows/pg`     | `packages/duraflows-pg`     | PostgreSQL persistence adapter (`pg`)   |
| `@duraflows/kysely` | `packages/duraflows-kysely` | PostgreSQL persistence adapter (Kysely) |
| `@duraflows/nestjs` | `packages/duraflows-nestjs` | NestJS module integration               |

## Integration tests

The `pg` and `kysely` integration suites need a PostgreSQL 13+ database. Without `DATABASE_URL`
they are skipped; CI's `integration` job runs them against PostgreSQL 16 with
`REQUIRE_INTEGRATION_DB=1`, which turns a missing database into a failure:

```bash
docker run --rm -d --name duraflows-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=duraflows_test -p 5432:5432 postgres:16
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/duraflows_test REQUIRE_INTEGRATION_DB=1 \
  pnpm vitest run packages/duraflows-pg/tests/integration packages/duraflows-kysely/tests/integration
```

## NestJS versions

`@duraflows/nestjs` supports NestJS 11 and 12. The lockfile tracks NestJS 12; CI's `nestjs-compat` job also re-resolves NestJS 11 (the 11.0.0 floor and the latest 11.x) and runs the package tests plus a smoke test of the packed `dist`, loaded through both `require()` (Node's `require(esm)`) and `import`. If you change `packages/duraflows-nestjs`, check NestJS 11 locally too, without committing the resulting `package.json`/lockfile changes:

```bash
pnpm --filter @duraflows/nestjs add -D "@nestjs/common@^11" "@nestjs/core@^11" "@nestjs/testing@^11" "@nestjs/platform-express@^11"
pnpm run build
pnpm vitest run packages/duraflows-nestjs
node scripts/smoke-nestjs-consumer.mjs   # packs core + nestjs and boots a real app (needs network for npm install)
git checkout -- packages/duraflows-nestjs/package.json pnpm-lock.yaml && pnpm install
```

## Mutation testing

`pnpm run test:mutation` (unit suites) and `pnpm run test:mutation:postgres` (PostgreSQL adapters;
needs `DATABASE_URL` pointing at a disposable test database) run
[Stryker](https://stryker-mutator.io/). They are slow and run locally only, not in CI.

## Reporting issues

Use [GitHub Issues](https://github.com/camcima/duraflows/issues) to report bugs or request features. Please include:

- Steps to reproduce (for bugs)
- Expected vs actual behavior
- Node.js and PostgreSQL versions

## Dependencies

- pnpm refuses packages published less than 7 days ago (`minimumReleaseAge`); Dependabot waits
  the same 7 days before opening a PR.
- Install scripts are denied by default. Allowing one means an `allowBuilds` entry in
  `pnpm-workspace.yaml` with a reason.
- Security advisories are scanned by OSV-Scanner and the scan blocks CI. Ignoring one needs a
  per-advisory `[[IgnoredVulns]]` entry in `osv-scanner.toml` with an `ignoreUntil` date at most
  90 days out and a reason.

## Releasing

Maintainers: see [RELEASING.md](./RELEASING.md). Releases are published by CI; nothing is
published from a laptop.

## License

By contributing, you agree that your contributions will be licensed under the project's license.
