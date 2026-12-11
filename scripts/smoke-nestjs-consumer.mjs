#!/usr/bin/env node
// Smoke-tests the *published* shape of @duraflows/nestjs against the NestJS
// major installed in the workspace.
//
// vitest runs the TypeScript sources through aliases, so it never loads
// dist/. This script packs @duraflows/core and @duraflows/nestjs, installs the
// tarballs into a throwaway consumer next to the same
// @nestjs/{common,core,platform-express} versions the workspace resolved, and
// boots a real HTTP app twice: once through require() and once through import.
// The packages are ESM-only, so both runs load the same dist/ build; the
// require() run goes through Node's require(esm) (unflagged from Node 22.12),
// as do NestJS 12's own ESM-only packages.
//
// Each run also checks that require() and import() of @duraflows/core and
// @duraflows/nestjs hand back the very same module objects in one process. A
// dual ESM + CJS build loaded two copies, which broke `instanceof`,
// `@Catch(WorkflowError)` and the DI tokens / discovery metadata keys that
// @duraflows/nestjs creates per load.
//
// Run after `pnpm run build`:  node scripts/smoke-nestjs-consumer.mjs
// Test another supported version without changing the workspace lockfile:
// NEST_SMOKE_VERSION=11.0.0 node scripts/smoke-nestjs-consumer.mjs

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const nestjsPkgDir = join(repoRoot, 'packages/duraflows-nestjs');
const corePkgDir = join(repoRoot, 'packages/duraflows-core');

// Read versions from disk: NestJS 12 no longer exports ./package.json, so
// require("@nestjs/core/package.json") is not an option.
function installedVersion(name) {
  const manifest = join(nestjsPkgDir, 'node_modules', name, 'package.json');
  return JSON.parse(readFileSync(manifest, 'utf8')).version;
}

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
}

const nestVersions = {
  '@nestjs/common': process.env.NEST_SMOKE_VERSION || installedVersion('@nestjs/common'),
  '@nestjs/core': process.env.NEST_SMOKE_VERSION || installedVersion('@nestjs/core'),
  '@nestjs/platform-express':
    process.env.NEST_SMOKE_VERSION || installedVersion('@nestjs/platform-express'),
};

const workDir = mkdtempSync(join(tmpdir(), 'duraflows-nestjs-smoke-'));
const tarballDir = join(workDir, 'tarballs');
const consumerDir = join(workDir, 'consumer');

// Shared by both entrypoints. Plain JS (no TS decorators) so it runs as-is
// under Node; decorators are applied as functions.
const SCENARIO = String.raw`
"use strict";
module.exports = async function scenario({ common, core, duraflows }) {
  const { Module } = common;
  const { NestFactory } = core;
  const { WorkflowModule, WorkflowCommand } = duraflows;

  const instances = new Map();
  const history = [];
  const receipts = new Map();
  let approvals = 0;
  const persistence = {
    instanceStore: {
      async create(i) { instances.set(i.uuid, structuredClone(i)); },
      async findByUuid(u) { return instances.get(u) ?? null; },
      async lockByUuid(u) { return instances.get(u) ?? null; },
      async update(i) { instances.set(i.uuid, structuredClone(i)); },
      async findExpired() { return []; },
    },
    historyStore: {
      async append(e) { history.push(e); return "h-" + history.length; },
      async findByInstanceUuid(u) { return history.filter((h) => h.workflowInstanceUuid === u); },
    },
    transactionRunner: { async runInTransaction(cb) { return cb(); } },
    // This smoke fixture verifies published wiring; real adapter tests prove
    // transactional rollback and concurrent locking.
    idempotencyStore: {
      async find(uuid, key) { return receipts.get(uuid + ":" + key) ?? null; },
      async reserve(input) {
        receipts.set(input.workflowInstanceUuid + ":" + input.key, { ...input, result: null, createdAt: new Date() });
      },
      async complete(uuid, key, result) { receipts.get(uuid + ":" + key).result = structuredClone(result); },
    },
  };

  class ApproveCommand {
    async execute() { approvals++; return { ok: true, code: "APPROVED" }; }
  }
  WorkflowCommand("smoke-approve")(ApproveCommand);

  const workflow = {
    name: "smoke-order",
    initialState: "pending",
    states: {
      pending: { events: { approve: { targetState: "approved", commands: [{ name: "smoke-approve" }] } } },
      approved: {},
    },
  };

  class AppModule {}
  Module({
    imports: [
      WorkflowModule.forRootAsync({
        enableControllers: true,
        useFactory: async () => ({ workflows: [workflow], persistence }),
      }),
    ],
    providers: [ApproveCommand],
  })(AppModule);

  const app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0, "127.0.0.1");
  const base = "http://127.0.0.1:" + app.getHttpServer().address().port;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  const failures = [];
  const expectStatus = (label, actual, expected) => {
    if (actual !== expected) failures.push(label + ": expected " + expected + ", got " + actual);
  };

  // @WorkflowCommand applied after @Injectable({ scope }) (written above it)
  // must keep the scope, so the registry's singleton-scope guard can fire.
  class ScopedCommand {
    async execute() { return { ok: true }; }
  }
  common.Injectable({ scope: common.Scope.TRANSIENT })(ScopedCommand);
  WorkflowCommand("smoke-scoped")(ScopedCommand);
  const scopeOptions = Reflect.getMetadata("scope:options", ScopedCommand);
  if (!scopeOptions || scopeOptions.scope !== common.Scope.TRANSIENT) {
    failures.push("@WorkflowCommand dropped the @Injectable scope: " + JSON.stringify(scopeOptions));
  }

  try {
    const created = await call("POST", "/workflows", { workflowName: "smoke-order" });
    expectStatus("create", created.status, 201);
    const uuid = created.body && created.body.uuid;

    expectStatus("get", (await call("GET", "/workflows/" + uuid)).status, 200);
    expectStatus("get malformed uuid", (await call("GET", "/workflows/not-a-uuid")).status, 400);
    expectStatus("validation", (await call("POST", "/workflows", { workflowName: 1, extra: true })).status, 400);
    expectStatus("available events", (await call("GET", "/workflows/" + uuid + "/events")).status, 200);
    expectStatus("trigger", (await call("POST", "/workflows/" + uuid + "/events/approve", {})).status, 201);
    expectStatus("trigger again (filter 409)", (await call("POST", "/workflows/" + uuid + "/events/approve", {})).status, 409);
    expectStatus("history @Type coercion", (await call("GET", "/workflows/" + uuid + "/history?limit=5")).status, 200);
    expectStatus("history @Max", (await call("GET", "/workflows/" + uuid + "/history?limit=9999")).status, 400);
    expectStatus("timeouts", (await call("POST", "/workflows/timeouts/process?limit=10")).status, 201);
    // No durable execution store is configured, so the execution routes answer 501.
    expectStatus("executions without a store", (await call("POST", "/workflows/executions/process")).status, 501);    const state = instances.get(uuid) && instances.get(uuid).currentState;
    if (state !== "approved") failures.push("final state: expected approved, got " + state);

    const keyedInstance = await call("POST", "/workflows", { workflowName: "smoke-order" });
    expectStatus("keyed create", keyedInstance.status, 201);
    const keyedPath = "/workflows/" + keyedInstance.body.uuid + "/events/approve";
    const request = { idempotencyKey: "approval:123", idempotencyFingerprint: "order:123" };
    const first = await call("POST", keyedPath, request);
    const replay = await call("POST", keyedPath, request);
    expectStatus("keyed trigger", first.status, 201);
    expectStatus("keyed replay", replay.status, 201);
    if (JSON.stringify(first.body) !== JSON.stringify(replay.body)) failures.push("replay result differs");
    if (approvals !== 2) failures.push("expected one approval per instance, got " + approvals);
    expectStatus("keyed conflict", (await call("POST", keyedPath, { ...request, idempotencyFingerprint: "changed" })).status, 409);
    expectStatus("null key validation", (await call("POST", keyedPath, { idempotencyKey: null })).status, 400);
  } finally {
    await app.close();
  }
  return failures;
};
`;

// Compares what require() and import() return for the same specifier. With a
// single ESM build they are the same namespace object, so class identity holds
// across both loaders.
const IDENTITY = String.raw`
"use strict";
module.exports = async function identity(requireFn) {
  const problems = [];
  for (const name of ["@duraflows/core", "@duraflows/nestjs"]) {
    const required = requireFn(name);
    const imported = await import(name);
    if (required !== imported) problems.push(name + ": require() and import() returned different module objects");
  }
  if (requireFn("@duraflows/core").WorkflowError !== (await import("@duraflows/core")).WorkflowError) {
    problems.push("WorkflowError differs between require() and import()");
  }
  return problems;
};
`;

const CJS_ENTRY = String.raw`
"use strict";
require("reflect-metadata");
const scenario = require("./scenario.cjs");
const identity = require("./identity.cjs");
(async () => {
  const failures = await scenario({ common: require("@nestjs/common"), core: require("@nestjs/core"), duraflows: require("@duraflows/nestjs") });
  failures.push(...(await identity(require)));
  console.log(JSON.stringify({ entry: require.resolve("@duraflows/nestjs"), failures }));
})().catch((error) => { console.error(error); process.exit(1); });
`;

const ESM_ENTRY = String.raw`
import "reflect-metadata";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const scenario = require("./scenario.cjs");
const identity = require("./identity.cjs");
const failures = await scenario({
  common: await import("@nestjs/common"),
  core: await import("@nestjs/core"),
  duraflows: await import("@duraflows/nestjs"),
});
failures.push(...(await identity(require)));
console.log(JSON.stringify({ entry: fileURLToPath(import.meta.resolve("@duraflows/nestjs")), failures }));
`;

let failed = false;
try {
  console.log(`NestJS under test: ${JSON.stringify(nestVersions)} on Node ${process.version}`);

  run('pnpm', ['pack', '--pack-destination', tarballDir], corePkgDir);
  run('pnpm', ['pack', '--pack-destination', tarballDir], nestjsPkgDir);
  const tarballs = readdirSync(tarballDir).map((f) => join(tarballDir, f));

  mkdirSync(consumerDir);
  writeFileSync(
    join(consumerDir, 'package.json'),
    JSON.stringify({ name: 'smoke-consumer', private: true }),
  );
  writeFileSync(join(consumerDir, 'scenario.cjs'), SCENARIO);
  writeFileSync(join(consumerDir, 'identity.cjs'), IDENTITY);
  writeFileSync(join(consumerDir, 'main.cjs'), CJS_ENTRY);
  writeFileSync(join(consumerDir, 'main.mjs'), ESM_ENTRY);

  run(
    'npm',
    [
      'install',
      '--no-audit',
      '--no-fund',
      '--no-package-lock',
      ...Object.entries(nestVersions).map(([name, version]) => `${name}@${version}`),
      'reflect-metadata@^0.2.0',
      'rxjs@^7.1.0',
      ...tarballs,
    ],
    consumerDir,
  );

  const cases = [
    // Both loaders resolve the single ESM build; require() goes through require(esm).
    { name: 'CJS (require)', file: 'main.cjs', expectedEntry: join('dist', 'index.js') },
    { name: 'ESM (import)', file: 'main.mjs', expectedEntry: join('dist', 'index.js') },
  ];
  for (const c of cases) {
    const output = run(process.execPath, [c.file], consumerDir).trim().split('\n').pop();
    const { entry, failures } = JSON.parse(output);
    const problems = [...failures];
    if (!entry.endsWith(join('@duraflows', 'nestjs', c.expectedEntry))) {
      problems.push(`resolved ${entry}, expected .../${c.expectedEntry}`);
    }
    if (problems.length > 0) {
      failed = true;
      console.error(`✗ ${c.name}\n  - ${problems.join('\n  - ')}`);
    } else {
      console.log(
        `✓ ${c.name} → ${c.expectedEntry}; require() and import() share one module instance`,
      );
    }
  }
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
