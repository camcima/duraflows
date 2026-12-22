# Changelog

## [8.2.0](https://github.com/camcima/duraflows/compare/v8.1.0...v8.2.0) (2026-12-22)

Fixes the defects found in an architecture review of 8.1.0: lost database connections, failures inside best-effort commands, context that was silently overwritten or dropped, and guards that a typo could disable. Timeout sweeps and durable workers no longer wait behind a busy instance. There are no breaking API changes and no new migrations, but some behavior changes: read the Notes. **Kysely users have one line to add.**

### Features

All from ([#167](https://github.com/camcima/duraflows/issues/167)) ([09bc27f](https://github.com/camcima/duraflows/commit/09bc27fd94bb9652fcdb1d08e23d6d0b11157e81)), except the last one ([#168](https://github.com/camcima/duraflows/issues/168)) ([c4620d0](https://github.com/camcima/duraflows/commit/c4620d0b88d6e078aad52bde71421ca1a5977666)).

* **core:** commands and guards receive `workflowInstanceUuid`, `workflowName`, `definitionVersion` and `eventName`, and during a timeout `timeout.idempotencyKey` and `timeout.attempt`. The key stays the same when the timeout is retried
* **core:** version conflicts throw the new `ConcurrentModificationError`, a `WorkflowError`
* **kysely:** `handlePoolClientErrors(pool)` keeps a lost connection from ending the process
* **nestjs:** the module accepts `maxOnEnterDepth` and exports `WORKFLOW_DEFINITION_STORE`
* **core:** stores can implement the optional `tryLockByUuid` and `findDueRefs`; pg and kysely do

### Bug Fixes

All from ([#167](https://github.com/camcima/duraflows/issues/167)) ([09bc27f](https://github.com/camcima/duraflows/commit/09bc27fd94bb9652fcdb1d08e23d6d0b11157e81)).

* **pg:** a connection lost while a command awaits other work no longer ends the process; the call rejects
* **pg:** migration 002 no longer acts on a `workflow_history` table outside the search path
* **core:** a failed statement in a best-effort command no longer aborts the whole transition
* **core:** work that outlives its transaction no longer runs on the finished one's connection
* **core:** an event that stays in its state keeps what its commands wrote to the context
* **core:** assigning a new object to `ctx.context` replaces the context; it was ignored
* **core:** a result or context PostgreSQL cannot store is reported with the command's name
* **core:** a malformed `guard` fails validation; it left the event unguarded
* **core:** `retryExecution()` refuses an execution that cannot succeed, and an `onEnter` chain that is too deep parks at once
* **core:** a migration dry run reports busy instances as failures, like the real run
* **core:** a failed startup executability check is not repeated by every call
* **nestjs:** a version conflict returns 409 instead of 500

### Performance

* **core:** timeout sweeps and durable workers pass over an instance another transaction holds instead of waiting for it, and workers read less per execution ([#168](https://github.com/camcima/duraflows/issues/168)) ([c4620d0](https://github.com/camcima/duraflows/commit/c4620d0b88d6e078aad52bde71421ca1a5977666))

### Notes

* **Kysely: call `handlePoolClientErrors(pool)` once** on the `pg.Pool` you give to `PostgresDialect`, before the first query. Kysely does not expose the pool's clients, so without this call a connection lost during a transaction still ends the process. `@duraflows/pg` needs no change.
* **Events that stay in their state.** An event that succeeds without a `targetState` no longer merges the state's declared `context` again. If you relied on that reset, name the current state as `targetState`. The state's timeout still restarts and its `onEnter` still runs, as before.
* **Stricter definitions.** A `guard` must be an object with a non-empty `name`, and so must every command reference. This also applies to stored versions: with the default `onUnresolvable: "fail"`, one that is malformed and still has active instances fails `initialize()`. Unknown properties, such as a misspelled `guard`, are logged with `console.warn` unless you pass `onValidationWarning`.
* **Best-effort commands lose their own writes when they throw.** They now run in a savepoint on the synchronous path, and for `transactional` durable commands. Writes made before returning `{ ok: false }` are still kept.
* **Await nested workflow calls.** One that is still running when its transaction ends now rejects with a `WorkflowError`.
* **Durable workers report a locked instance as `skipped`** instead of waiting for it, and the next batch picks it up.
* **Custom adapters** keep working unchanged. To get the savepoint behavior, nested `runInTransaction` calls must run in savepoints.

### Documentation

* **skills:** cover 8.x errors, HTTP statuses, limits and command scopes ([6502413](https://github.com/camcima/duraflows/commit/6502413d9f56be6742435f5c8b2019359ab151aa))

## [8.1.0](https://github.com/camcima/duraflows/compare/v8.0.0...v8.1.0) (2026-12-04)

Finishes the security and robustness review begun in 8.0.0: malformed or extreme definitions and settings now fail clearly at startup or construction, the startup check covers queued durable executions, and durable workers stop re-running commands whose results cannot be stored. There are no breaking API changes, but read the Notes. Definitions that hold a `Date` need a one-time step after upgrading.

### Bug Fixes

* **core:** bound durableExecution lease and retry delays ([21c17d0](https://github.com/camcima/duraflows/commit/21c17d0f2a56e2c611b4edf2b491f514177b74e6)), references [#153](https://github.com/camcima/duraflows/issues/153)
* **core:** count queued durable executions in the startup executability check ([88d1eb4](https://github.com/camcima/duraflows/commit/88d1eb43e13ea17221fdad901a0f56b1d4594912))
* **core:** deep-freeze already-frozen containers ([9030d19](https://github.com/camcima/duraflows/commit/9030d195e4297cd13f59408c6079e6500a39814d))
* **core:** hash definitions in the JSON form the stores persist ([9016183](https://github.com/camcima/duraflows/commit/90161837c38b3e508926227c7a7ebda0b56a2aad))
* **core:** park durable executions whose command result cannot be stored ([055e018](https://github.com/camcima/duraflows/commit/055e01814ca156fde7b0231aea1a91a4327abe6c))
* **core:** validate malformed definitions and bound timeout durations ([a1d4949](https://github.com/camcima/duraflows/commit/a1d4949bdf7c02f405ec03fcb7ccab78066cad3b))
* **nestjs:** answer 501 when durable execution is not configured ([777e21c](https://github.com/camcima/duraflows/commit/777e21c9e67997de265a161e8f04c19fcdd81e99))
* **nestjs:** keep @Injectable scope options on @WorkflowCommand classes ([7578c2a](https://github.com/camcima/duraflows/commit/7578c2a625323228a5bf4c5155d2e156142d74a5))

### Notes

* **Definitions that hold a `Date` (or any value with `toJSON`) now hash by their JSON form**, the form the pg and kysely stores persist. Before, such a value hashed as `{}`, so an older stored version holding one could never be resolved again. After upgrading, rows stored for such a definition still carry the old hash and `initialize()` reports that its content changed. Either recompute the stored hashes with the exported `computeDefinitionHash` once every process runs 8.1, which is recommended and needs no version bump, or bump the definition's `version` during a rolling deploy. See [Definition versions](./docs/workflow-definitions.md#definition-versions). Ordinary JSON definitions hash exactly as before.
* **The startup executability check covers queued durable executions.** A stored version is in use when unfinished (pending, running or parked) durable executions captured it, including for `versionPolicy: "latest"` workflows, where only their commands are checked. A deploy that unregisters a command such executions still need now fails `initialize()` under `onUnresolvable: "fail"` instead of parking those executions later. Execution stores gain the optional `countUnfinishedExecutionsUsingDefinition`; pg and kysely implement it, and custom stores without it keep the previous behaviour.
* **Unstorable command results park immediately.** A durable command whose result or context PostgreSQL cannot store (a NUL character, an unpaired surrogate, or a non-JSON value such as a `BigInt`) parks the execution right away, with a diagnostic, instead of re-running the command up to `maxAttempts` times.
* **Limits:** timeout durations, `timeoutRetry` delays and `durableExecution` lease and retry delays above `MAX_TIMEOUT_MS` (1e15 ms, about 31,700 years, newly exported) are rejected at validation or construction instead of producing an Invalid Date at runtime.
* **Malformed definitions** (for example no `states` object, or a `null` state) are reported as `WorkflowDefinitionError` validation errors, including from stored snapshots in the startup check, instead of a raw `TypeError`. Some validator messages are reworded.
* **NestJS:**
  * `@WorkflowCommand` now keeps the options of an `@Injectable()` applied first, so a `TRANSIENT` or `REQUEST`-scoped command fails at startup as documented instead of silently becoming a singleton.
  * `DurableExecutionNotSupportedError` and `IdempotencyNotSupportedError` now return **501 Not Implemented** with a fixed message, instead of a sanitized 500.
  * The README labels the timeout and execution `process`, retry and cancel routes as operator routes.
* **Docs, templates and CI:** quickstarts wire up a validator, the skill templates no longer write raw error text into command results, and CI actions are pinned to commit SHAs.

## [8.0.0](https://github.com/camcima/duraflows/compare/v7.4.1...v8.0.0) (2026-12-04)

duraflows 8 ships every package as ESM only on Node.js 22.12+, which removes the dual-package hazard (two copies of a package loaded in one process). It also fixes a batch of issues from a security and robustness review: unstorable input and error text can no longer roll back transitions or abort sweeps, durable executions whose instance changed out of band now park instead of blocking the queue, and the NestJS adapter answers client errors with 404/409 instead of 500/400. See [Upgrading to 8.0.0](./docs/getting-started.md#upgrading-to-800-esm-only-packages).

### ⚠ BREAKING CHANGES

* **ESM only, Node.js 22.12+.** The CommonJS build is gone, and `engines.node` is `>=22.12` (7.x allowed Node.js 20). CommonJS apps, including the default NestJS CLI setup, keep working through Node's `require(esm)`. TypeScript projects on `"module": "node16"`/`"node18"` must switch to `"nodenext"` or `"node20"`. Jest with the default CommonJS setup needs extra configuration; Vitest 4.1+ needs none. See [Upgrading to 8.0.0](./docs/getting-started.md#upgrading-to-800-esm-only-packages).
* **nestjs:** the durable-execution routes no longer return `leaseToken`. `leaseUntil` and all other fields are unchanged, and the response type is exported as `DurableExecutionResponse`.

### Features

* drop Node.js 20 support ([#129](https://github.com/camcima/duraflows/issues/129)) ([a231854](https://github.com/camcima/duraflows/commit/a231854011104973847cba6b864f90d183f9c20b))
* **nestjs:** map unknown workflows and execution control errors to 404/409 ([35a3367](https://github.com/camcima/duraflows/commit/35a3367713882fd7da2a67dcdd5cf5975cc09181))
* **nestjs:** omit leaseToken from durable execution responses ([889e75b](https://github.com/camcima/duraflows/commit/889e75b87694d5c323e4a87d028ee64c3cabeae7))
* ship ESM only and require Node.js 22.12 ([375ff96](https://github.com/camcima/duraflows/commit/375ff96ddcfdc04911cb604415bed00bab5d23e5))

### Bug Fixes

* **core:** keep Mermaid keyword state names from breaking diagrams ([ccdab02](https://github.com/camcima/duraflows/commit/ccdab020c29abdb7b37358af5bfba9d4b84c2c1c))
* **core:** keep the timeout sweep running on hostile throws and bound batch result errors ([97d5825](https://github.com/camcima/duraflows/commit/97d5825a19892416815db490ea8b9b0ac5ef078b))
* **core:** make conformance kits catch unscoped idempotency lookups and lock-free instance reads ([313fc38](https://github.com/camcima/duraflows/commit/313fc38846ca612b81e206540898f78148394ad7))
* **core:** park durable executions whose instance version drifted ([0482f07](https://github.com/camcima/duraflows/commit/0482f07a6bb405bf234b8c4fd0b8d5efc123c6be))
* **core:** reject event input PostgreSQL cannot store before commands run ([27f24a8](https://github.com/camcima/duraflows/commit/27f24a86abd29b6b20a47f27f71e02f8d59cbce0))
* **core:** sanitize best-effort diagnostics on the non-durable path ([51149b1](https://github.com/camcima/duraflows/commit/51149b176939394b049185a04651206b4947d773))
* **nestjs:** resolve discovered commands by provider token ([8a9a00b](https://github.com/camcima/duraflows/commit/8a9a00b6f715a5e26cd0a9063f04dfb79c501399))
* **pg,kysely:** reject transaction timeouts above PostgreSQL's maximum ([b87d910](https://github.com/camcima/duraflows/commit/b87d910bb148deef2186ec9ccb00a93d0718393c))
* **skills:** refund payment on saga cancel and harden template side effects ([bdddb4f](https://github.com/camcima/duraflows/commit/bdddb4f2fa44e002f0e4257fe74a5769975f392e))

### Notes

* **HTTP status changes (nestjs).** An unknown `workflowName` returns 404 (was 500). Retry or cancel of a missing durable execution returns 404 (was 400, while `GET` already returned 404). Retry of a non-parked execution, or cancel of a completed or actively leased one, returns 409 (was 400). Core gains `WorkflowNotFoundError`, `DurableExecutionNotFoundError` and `DurableExecutionStateError`. They subclass `WorkflowDefinitionError` / `InvalidArgumentError`, so existing `instanceof` checks still match, and messages are unchanged.
* **Input PostgreSQL cannot store is rejected up front.** `triggerEvent`, `createInstance` and `enqueueEvent` throw `InvalidArgumentError` (400 in NestJS) for a NUL character or unpaired UTF-16 surrogate in persisted input, a NUL in `eventName`, or metadata `JSON.stringify` cannot serialize. Before, this failed late with a raw database error after commands had already run. In-memory stores now reject the same input. Some durable validation messages now name the field (e.g. `subject must be a JSON value`).
* **Best-effort and batch diagnostics are sanitized.** A best-effort command's thrown text, the timeout sweep's `failed`/`parked` entries and the worker poll's `failed[].error` replace NUL and lone surrogates with U+FFFD and are capped at 2,000 characters. The best-effort `{ name, message, stack? }` shape is unchanged. A hostile thrown value no longer aborts the timeout sweep.
* **Version-drifted durable executions park.** An execution whose instance row changed outside it is parked with `lastError` `Instance changed during durable execution (expected version N, found M)`, instead of failing on every poll at the front of the queue. `cancelExecution` recovers it.
* **NestJS command discovery** resolves commands by DI token, so `{ provide: TOKEN, useClass: Command }` providers work at runtime. `useFactory` and `useValue` command providers are documented as unsupported.
* **Custom adapters:** the instance-store conformance kit now asserts that `lockByUuid` and `findExpired` throw outside a transaction. The idempotency kit checks per-instance key scoping when `setup()` returns the new optional `secondInstance`.
* **pg / kysely:** `lockTimeoutMs` and `statementTimeoutMs` above 2,147,483,647 ms are rejected at construction instead of failing every transaction.

## [7.4.1](https://github.com/camcima/duraflows/compare/v7.4.0...v7.4.1) (2026-10-05)

### Bug Fixes

- Include pending, running, and parked durable snapshots in definition retirement counts, without double-counting instances. Custom durable stores need optional `countInstancesUsingDefinition` for version inspection; no schema migration is required.
- Preserve omitted queued subjects as `undefined` for guards and commands, matching synchronous execution.
- Sanitize and bound persisted retry and converted best-effort diagnostics so NUL and malformed Unicode cannot prevent recovery-state writes.

## [7.4.0](https://github.com/camcima/duraflows/compare/v7.3.0...v7.4.0) (2026-10-05)

Queue events with `enqueueEvent` and use `processPendingExecutions` to persist progress between commands. Recovery resumes from the last checkpoint with renewable leases, fencing, retries, and stable command idempotency keys. Transactional command references can commit database writes and their checkpoint together. Execution inspection, retry, cancellation, and NestJS integration are included.

Apply optional migration `008_durable_execution.sql` and enable `{ durableExecution: true }` on the pg or Kysely provider in every participating runtime before accepting queued events. Configure worker polling and retry policy on the runtime. Existing synchronous `triggerEvent` calls remain compatible.

External effects have at-least-once delivery: pass `ctx.durable.idempotencyKey` to downstream services to deduplicate retries after a crash. Earlier command checkpoints remain committed if a later command fails. Documentation and all five repository skills cover setup and these guarantees. See [Durable command execution](https://github.com/camcima/duraflows/blob/v7.4.0/docs/durable-execution.md).

### Features

* add opt-in durable command progress ([580676f](https://github.com/camcima/duraflows/commit/580676f4ecf7ac6bad35df6c968d1d6ce4f33977))

### Bug Fixes

- **ci:** use the pinned official Codecov CLI and direct legacy upload API to restore coverage reporting while retaining upload failure enforcement ([2319738](https://github.com/camcima/duraflows/commit/2319738e1a7e4d8cae72b496cf5cf02e30eaacc3)).

## [7.3.0](https://github.com/camcima/duraflows/compare/v7.2.0...v7.3.0) (2026-10-04)

Retry committed event requests with a stable `idempotencyKey` without rerunning guards, commands, entry chains, or observers. Optional `idempotencyFingerprint` detects conflicting inputs. Receipts roll back with workflow writes; success, routed failure, and guard rejection replay their original result.

Apply optional migration `007_event_idempotency.sql`, then enable `{ idempotency: true }` on the pg or Kysely provider. Existing unkeyed calls remain unchanged. External effects before a rollback still need downstream idempotency. Documentation and all five repository skills include the feature. See [Event idempotency](https://github.com/camcima/duraflows/blob/v7.3.0/docs/event-idempotency.md).

### Features

* add opt-in durable event idempotency ([0edc07a](https://github.com/camcima/duraflows/commit/0edc07ac744bed636a164f19fe75864722c76398))

## [7.2.0](https://github.com/camcima/duraflows/compare/v7.1.0...v7.2.0) (2026-09-28)

`migrateInstances` becomes practical on large, mature tables: state filters, a resumable cursor, warnings, and interruption that carries its partial result. This release also fixes several durability bugs in definition versioning that were found in review. See [Migrating instances](./docs/workflow-definitions.md#migrating-instances).

### Features

* **core:** add state hints to findInstanceUuids ([40098e3](https://github.com/camcima/duraflows/commit/40098e3b1257f604adc3aaa9acdca0fc9527a644))
* **core:** filter, resume and harden migrateInstances ([545488a](https://github.com/camcima/duraflows/commit/545488a7405058c25ec4ef88a16c0ac170845fe5))
* **core:** `migrateInstances` accepts `states` / `excludeStates` (applied in the store query), and a `cursor` with `nextCursor` so batch loops never examine an instance twice. It returns `warnings` for target versions that reference commands or guards this process hasn't registered, and throws `MigrationInterruptedError` (re-exported by `@duraflows/nestjs`) with the partial result and a resume cursor when listing candidates fails.

### Bug Fixes

* **core:** write a version's snapshot in the same transaction that stamps an instance ([4e93578](https://github.com/camcima/duraflows/commit/4e935781b19bc36bec491757494c3d0358b34031))
* **core:** re-check a pinned instance's cached snapshot against the store ([345fe85](https://github.com/camcima/duraflows/commit/345fe856a1c876d9ce115ef38ae7871719f6540e))
* **core:** count event-less states with an onEnter as terminal ([8f1e84a](https://github.com/camcima/duraflows/commit/8f1e84a9c7ede8e32545c51b3c1d7d720f9b1a58))
* **core:** never record a timeout failure on a row that changed since the scan ([d1dea44](https://github.com/camcima/duraflows/commit/d1dea4410a5b108486518741ee94e0f67bfda39d))
* **kysely:** reject a transaction PostgreSQL silently rolled back at COMMIT ([e2658af](https://github.com/camcima/duraflows/commit/e2658afaaea720e3dd9977dadd936b849add5c39))
* **core:** keep own __proto__ keys in the definition content hash ([87a597f](https://github.com/camcima/duraflows/commit/87a597f46aacbaf3a5a645f38b4caf1f673a952e))

### Notes

* **Instance and snapshot always commit together.** Every write that stamps an instance with a new definition version (`createInstance`, adopting the latest version, a migration) also writes that version's snapshot in the same transaction. That now holds for caller-owned transactions too. The cost is one insert-if-absent per `createInstance` or version change. Before, a lazy `initialize()` inside a transaction that rolled back, or a concurrent request's uncommitted sync, could leave instances pinned to a version missing from the store.
* **Pinned instances re-check their snapshot.** An instance pinned to an older version re-reads that version's row on each resolution and reuses the cached copy only while its content hash matches.
* **Behaviour changes for 7.1 callers:**
  * a `transformContext` returning a `Date`, `Map` or class instance now fails that instance (arrays and non-objects were already rejected);
  * a misbehaving `findInstanceUuids` page interrupts the call, or is truncated if it returns too many rows;
  * a store error while listing candidates arrives as `MigrationInterruptedError` with the original error in `cause`;
  * `MigrateInstancesResult` gains the required fields `nextCursor` and `warnings` (update hand-built results, mocks and exact `toEqual` assertions).
* **Custom adapters:** `findInstanceUuids` accepts optional `states` / `excludeStates` hints, which may be ignored. Its pages must ascend by UUID string comparison: an adapter whose native UUID order differs (for example SQL Server `uniqueidentifier`) must order by the canonical lowercase text form. A custom runner should reject a COMMIT that PostgreSQL silently turned into a ROLLBACK, as both bundled adapters now do.
* **Definitions with an own `"__proto__"` key** (possible after `JSON.parse`) now hash differently than in 7.1, so `initialize()` reports that their content changed. Bump their `version` when upgrading. Ordinary definitions hash exactly as before.
* **Testing peer:** `@duraflows/core` now accepts vitest 5 as its optional peer (`^4.0.0 || ^5.0.0`) for the `@duraflows/core/testing` conformance suites.
* **Docs, skills and evals** were brought in line with 7.2 (#113).
* **A state with no events is terminal even if it has an `onEnter`**, so a final state that only sends an entry notification no longer keeps its version active forever.

## [7.1.0](https://github.com/camcima/duraflows/compare/v7.0.0...v7.1.0) (2026-09-28)

Operators can now move in-flight instances from one definition version to another. This is the escape hatch that 7.0's pinning needed: it retires old versions, reaches in-flight instances with a fix, and rescues instances stuck on a missing or incompatible snapshot. See [Migrating instances](./docs/workflow-definitions.md#migrating-instances).

### Features

* **core:** add the optional findInstanceUuids store method ([c35060a](https://github.com/camcima/duraflows/commit/c35060a97e04d7640e3db75ed237b3a2196c2438))
* **core:** migrate instances between definition versions ([3fcd098](https://github.com/camcima/duraflows/commit/3fcd098a173b46ab9a5a24cc0268d6da5b892910))
* **nestjs:** expose migrateInstances on WorkflowService ([e31c398](https://github.com/camcima/duraflows/commit/e31c3985657f6dd345cdf0388b156b2de423f9f4))

### Notes

* **Migration only relabels.** It runs no commands, guards or `onEnter`. Each instance moves in its own transaction:
  * the state is mapped, or kept when a state of the same name exists in the target version;
  * `context` can be reshaped with `transformContext`;
  * the deadline is recomputed from `lastTransitionAt`, so elapsed time is kept;
  * `timeoutRetry` is cleared, which un-parks the instance;
  * a `$migrated` history row is written.
* **Dry run first.** `dryRun: true` reports what would be migrated, skipped (with a reason) or failed, and writes nothing.
* **Observers receive migrations**, with `triggerEvent: "$migrated"`, including for completed instances on the old version. Observers with side effects should ignore that trigger.
* **Batching:** migrated instances leave `fromVersion`. Skipped and failed ones stay on it and are examined again by the next call.
* **Rescue:** migration runs the definition sync but not the startup executability check, so it can fix what the check reports. If the check is blocking boot (for example in NestJS), run the migration from a one-off script, or deploy temporarily with `onUnresolvable: "warn"`.
* **Custom persistence adapters work unchanged.** Implement the optional `WorkflowInstanceStore.findInstanceUuids` to migrate without listing `instanceUuids`.

## [7.0.0](https://github.com/camcima/duraflows/compare/v6.1.0...v7.0.0) (2026-09-28)

Instances now run on the definition version they were stamped with, not on whatever is registered today. Deploying a definition that renames a state or changes an event no longer changes the rules for instances already in flight. Read [Upgrading to 7.0.0](./docs/workflow-definitions.md#upgrading-to-700) before deploying.

### ⚠ BREAKING CHANGES

* **core:** instances are pinned to their definition version by default. With a definition store configured, an existing instance runs the version it was stamped with, loaded from the stored snapshot; new instances start on the latest version. Because 6.x re-stamped instances on every transition, an instance that has been idle since an earlier version bump reverts to that version's rules. Set `versionPolicy: "latest"` on a definition to keep the 6.x behaviour for that workflow. Instances created before 5.0 (unstamped) still run the latest version and adopt it on their next transition.
* **core:** custom persistence adapters must implement `WorkflowDefinitionStore.listVersions(workflowName)` and `WorkflowInstanceStore.countInstances({ workflowName, definitionVersion, excludeStates })`. The shared conformance suites cover both.
* **core:** event names starting with `$` are rejected by definition validation. The prefix is reserved for system events.
* **core:** with a definition store configured, `initialize()` fails when a stored version that still has active instances references an unregistered command or guard, or is structurally invalid. Set `onUnresolvable: "warn"` to log instead. NestJS runs `initialize()` during module init, so this fails application startup; other apps should call `await runtime.initialize()` at boot, or the first operation fails instead.

### Features

* **core:** add listVersions and countInstances to the store contract ([e7fe7c8](https://github.com/camcima/duraflows/commit/e7fe7c8108374265b72f1ec11505f73dfacd3ba6))
* **core:** add versionPolicy, IncompatibleDefinitionError and DefinitionResolver ([cf05c04](https://github.com/camcima/duraflows/commit/cf05c049f1ed74c6128865445f342d593d3276b1))
* **core:** check stored versions are executable at startup; add listDefinitionVersions ([196d1f3](https://github.com/camcima/duraflows/commit/196d1f33eee89005f936a9ede604962a5a36445c))
* **core:** execute each instance on its pinned definition version ([c642ed6](https://github.com/camcima/duraflows/commit/c642ed633d74d477d44904379b6d653b0197ff75))
* **core:** reserve the "$" prefix for event names ([ef13b0e](https://github.com/camcima/duraflows/commit/ef13b0e83ee552a32170e8e6e9a35fd88f5db01b))
* **nestjs:** expose onUnresolvable, listDefinitionVersions and map IncompatibleDefinitionError ([9ef869f](https://github.com/camcima/duraflows/commit/9ef869f6da595c25b9e4644e8858bfdcacd51d70))
* **pg:** add migration 006 indexing instances by definition version ([c677c37](https://github.com/camcima/duraflows/commit/c677c3759217c86e64446fb1185d1f9a83513120))

### Notes

* **Rollout:** deploy 7.0.0 to every worker with unchanged definitions first, and bump a definition version only once no 6.x worker is left. A 6.x worker runs every instance on the latest definition and re-stamps it. Before upgrading, check which versions your instances are stamped with (the query is in the upgrade guide).
* **`versionPolicy: "latest"`:** an instance whose current state the latest definition lacks throws `IncompatibleDefinitionError` instead of running on a definition that cannot describe it. The NestJS exception filter maps it to 409 Conflict.
* **Retiring old commands:** keep the commands and guards an old version uses registered until `runtime.listDefinitionVersions(name)` reports `activeInstances: 0` for it. `WorkflowService.listDefinitionVersions()` exposes the same data in NestJS.
* **Migration 006** (`006_definition_version_index.sql`) is recommended, not required. It indexes `workflow_instances (workflow_name, definition_version)` so the startup check stays cheap on large tables. It is idempotent and can be pre-built `CONCURRENTLY`.
* **Without a definition store**, pinning is inactive: every instance runs the latest definition, and a one-time warning is logged. The bundled pg and Kysely providers always supply a store.
* **Deadlines:** a persisted `expiresAt` is recomputed only when a state is next entered, so changing a state's timeout in a new version doesn't move deadlines already waiting in it.

## [6.1.0](https://github.com/camcima/duraflows/compare/v6.0.0...v6.1.0) (2026-09-27)

### Features

* **nestjs:** accept the timeoutRetry option in WorkflowModule ([f7abaa8](https://github.com/camcima/duraflows/commit/f7abaa8dbb5e586c59f1e09e7e193f20fd494dbb))
* **nestjs:** re-export the timeout retry types ([84621c1](https://github.com/camcima/duraflows/commit/84621c1a95d4d1c70a03a1acd272db20d28f91d8))

### Notes

* **NestJS:** set `timeoutRetry` in `WorkflowModule.forRoot({ ... })` or return it from the `forRootAsync` factory. An invalid value fails module setup. This closes the follow-up noted in 6.0.0.
* **Store contract clarification:** `findExpired` returns instances that became due at the same moment in no particular order. This is documented behaviour, not a change.

## [6.0.0](https://github.com/camcima/duraflows/compare/v5.2.1...v6.0.0) (2026-09-27)

A timeout that keeps failing no longer starves healthy instances. Failed timeout attempts are retried with exponential backoff and parked after too many consecutive failures, with an operator API to list and re-arm parked instances. This closes the last finding of the 5.1.0 architecture review.

### ⚠ BREAKING CHANGES

* **pg / kysely:** apply migration `005_timeout_retries.sql` **before** deploying. It adds `timeout_attempts`, `timeout_retry_at`, `timeout_last_error` and `timeout_parked_at` to `workflow_instances`, plus two partial indexes. The runtime reads and writes these columns on every operation. Fresh installs via `generateMigrationSql()` already include them. The migration is idempotent (`if not exists`); on large tables, see [docs/persistence.md](./docs/persistence.md) for building the indexes `CONCURRENTLY` in advance.
* **core:** `WorkflowInstance.timeoutRetry` (`{ attempts, lastError, retryAt, parkedAt } | null`) is a new required field. Custom persistence adapters must map it, and code that builds `WorkflowInstance` literals (test mocks, for example) must add `timeoutRetry: null`.
* **core:** `WorkflowInstanceStore.findExpired` must skip parked instances and retries that aren't due yet, and order by `coalesce(timeout_retry_at, expires_at)`. `WorkflowInstanceStore.findParkedTimeouts({ limit, workflowName? })` is a new required method.
* **core:** `ProcessExpiredWorkflowsResult.parked` is a new required field. Hand-built result literals must add it.
* **kysely:** hand-written database types must add `timeout_attempts: Generated<number>`, `timeout_retry_at`, `timeout_last_error` and `timeout_parked_at`. Types declared as `interface AppDb extends WorkflowDatabase` pick them up automatically.

### Features

* **core:** list parked timeouts and re-arm them ([479701d](https://github.com/camcima/duraflows/commit/479701d525f07deefce10f7307c75afd82896e33))
* **core:** persist timeout retry state and list parked timeouts ([dd13aa4](https://github.com/camcima/duraflows/commit/dd13aa4d33811718fd172a7bdb42d63a5268bbcb))
* **core:** retry failing timeouts with backoff and park them after maxAttempts ([77e42eb](https://github.com/camcima/duraflows/commit/77e42eb6ec970c6dfcc963adafa25f92d35b8e2f))
* **nestjs:** expose findParkedTimeouts and rearmTimeout on WorkflowTimeoutService ([93b50db](https://github.com/camcima/duraflows/commit/93b50db2f3b8a63ca34a8f389ef1715ff404adb6))
* **pg:** add migration 005 for timeout retry state ([f799090](https://github.com/camcima/duraflows/commit/f7990902618cc71997b66cf21e403cada2d85e77))

### Notes

* **Retry policy:** set with the new `timeoutRetry` runtime option. The defaults are 1 minute initially, doubling each time, capped at 1 hour, and parked after 10 consecutive failures, about 4 hours after the first failure. A failure is anything that makes the timeout transaction throw. A command that fails and routes to an `errorState` is still a successful transition.
* **Visibility:** each failure is recorded in its own small transaction, so no history rows are written for failed attempts. The sweep result reports `failed[].attempts` / `failed[].retryAt` and the instances parked by that sweep. Error text is stored with NUL bytes replaced and truncated to 2000 characters.
* **Operator API:** `runtime.findParkedTimeouts()` lists parked instances. `runtime.rearmTimeout(uuid)` clears the retry state so the next sweep tries again. Any successful transition, including a manual `triggerEvent()`, also clears it.
* **Rollout:** finish rolling out to 6.0.0 promptly. 5.x workers don't write the new columns, so while old and new workers run side by side, a 5.x transition can leave stale retry state behind. Afterwards, review `findParkedTimeouts()` (see [docs/persistence.md](./docs/persistence.md)).
* **NestJS:** `WorkflowModule` doesn't expose the `timeoutRetry` option yet, so NestJS apps use the defaults.

## [5.2.1](https://github.com/camcima/duraflows/compare/v5.2.0...v5.2.1) (2026-09-27)

### Bug Fixes

* **pg:** evict a client whose ROLLBACK failed instead of returning it to the pool ([b7f61c4](https://github.com/camcima/duraflows/commit/b7f61c4cbb8e3ad246ea33127a658c3c023c7f4f))

### Notes

* New documentation on three transaction pitfalls:
  * Under a seeded transaction, an observer must `await` the duraflows calls it makes ([core runtime](./docs/core-runtime.md#firing-semantics)).
  * Don't start duraflows calls from timers or unawaited promises created inside a transaction ([persistence](./docs/persistence.md)).
  * Don't mix `kyselyWorkflowProvidersFromTransaction` with the long-lived `db`-bound providers in one transaction ([kysely README](./packages/duraflows-kysely/README.md)).

## [5.2.0](https://github.com/camcima/duraflows/compare/v5.1.0...v5.2.0) (2026-09-27)

### Features

* **core:** add a transaction runner conformance suite with savepoint semantics ([600adc9](https://github.com/camcima/duraflows/commit/600adc9e29137ba1fd006f5c90a6adc0214be832))
* **core:** add afterCommit to the transaction runner contract and ScopedTransactionContext ([f7cd84b](https://github.com/camcima/duraflows/commit/f7cd84b701d266e98cc534cc5ca53c46af0876cf))
* **core:** fire observers after the enclosing transaction commits ([9c99c2c](https://github.com/camcima/duraflows/commit/9c99c2ce802443a260c6fdfb5f67ef575291cdf7))
* **kysely:** run nested transactions in savepoints and deliver observers after commit ([e0ea547](https://github.com/camcima/duraflows/commit/e0ea547b71a09a71081017eafbb757f517f54b2d))
* **pg:** run nested transactions in savepoints and deliver observers after commit ([81d0e18](https://github.com/camcima/duraflows/commit/81d0e1893301092c86f0ae38eda4ea36f1180a22))

### Bug Fixes

* **core:** apply each onEnter hop before running the next state's commands ([#95](https://github.com/camcima/duraflows/issues/95)) ([f2b563f](https://github.com/camcima/duraflows/commit/f2b563ff289ae1c04119c3e75d101a4cb0b10b5b))
* **core:** reject inherited Object.prototype names as events and states ([#94](https://github.com/camcima/duraflows/issues/94)) ([3fb66a8](https://github.com/camcima/duraflows/commit/3fb66a8cdc8759c30da56e4accbd8637b7908566))
* **deps:** upgrade @camcima/finita to ^4.3.0 ([#93](https://github.com/camcima/duraflows/issues/93)) ([6268cb9](https://github.com/camcima/duraflows/commit/6268cb9e95aac99937476efe4c53f31a1002d7ac))

### Notes

* **Observers fire after commit.** When the runtime or an owner helper owns the transaction, observers fire only after it commits, and never if it rolls back. Before, a call nested in an outer transaction fired them as soon as the call returned.
* **New owner helpers:** `PgTransactionContext.transaction(pool, cb)` and `KyselyTransactionContext.transaction(db, cb)` share one transaction between your writes and duraflows, and fire observers after `COMMIT`. Called inside an already-active transaction, they join it as a savepoint instead of opening a second one.
* **Nested calls run in savepoints.** A failed workflow call nested in another transaction now rolls back its own writes, and the outer transaction stays usable. Before, the writes either committed with the outer transaction or left it aborted. This includes `processExpiredWorkflows` run inside your transaction.
* **Per-instance sweep observers.** `processExpiredWorkflows` fires each instance's observers after that instance commits, instead of all at once at the end of the sweep. This applies to every transaction runner.
* **Seeded transactions.** Under `PgTransactionContext.run` / `KyselyTransactionContext.run` (and `kyselyWorkflowProvidersFromTransaction`), observers fire once the seeded callback resolves, which is before your `COMMIT`. Nothing fires if the callback rejects. A duraflows call made by such an observer joins your still-open transaction, as in 5.1.0.
* **pg: seeded clients need `BEGIN`.** A client seeded with `PgTransactionContext.run` must be inside `BEGIN`, because nested calls now issue `SAVEPOINT`.
* **pg: silently rolled-back COMMIT.** When an earlier statement failed and its error was swallowed, PostgreSQL answers `COMMIT` with `ROLLBACK`. pg transactions now reject with `WorkflowError` in that case and fire no observers.
* **onEnter context.** Each onEnter hop is applied before the next state's commands run. Those commands see their own state's declared `context`, and a state's own onEnter command writes now win over its declared `context` values. Event commands are unchanged: the target state's declared context still wins over them.
* **Custom persistence adapters.** `WorkflowTransactionRunner.afterCommit` is optional; a runner without it keeps the previous observer timing. `ScopedTransactionContext` and `runAfterCommitCallbacks` are exported for adapter authors, and `runTransactionRunnerConformance` (from `@duraflows/core/testing`) checks after-commit delivery and savepoint isolation.

## [5.1.0](https://github.com/camcima/duraflows/compare/v5.0.0...v5.1.0) (2026-09-26)

### Features

* **nestjs:** support NestJS v12 alongside v11 ([#90](https://github.com/camcima/duraflows/issues/90)) ([836098a](https://github.com/camcima/duraflows/commit/836098ab2666ca41f9128049dea2de665965497b))

## [5.0.0](https://github.com/camcima/duraflows/compare/v4.1.0...v5.0.0) (2026-08-18)

### ⚠ BREAKING CHANGES

* **core:** `WorkflowInstance` gains a required `definitionVersion: number | null` property. Custom persistence adapters that construct `WorkflowInstance` must map it; adapters using the bundled `pgWorkflowProviders()` / `kyselyWorkflowProviders()` need no change.
* **kysely:** `WorkflowDatabase` gains a required `workflow_definitions` member, and both `WorkflowInstancesTable` and `WorkflowHistoryTable` gain a required `definition_version` column. Consumer database types written as `interface AppDb extends WorkflowDatabase` are unaffected; hand-listed database types must add them.
* **pg:** the database schema gains a `workflow_definitions` table and a nullable `definition_version` column on `workflow_instances` and `workflow_history`. Apply migration `004_definition_versions.sql` **before** deploying this release — the runtime writes these on every operation, and under NestJS an un-migrated database fails application startup.

### Features

* definition version stamping (workflow versioning phase 1) ([#81](https://github.com/camcima/duraflows/issues/81)) ([90226ab](https://github.com/camcima/duraflows/commit/90226ab0a61ac053524d955a4f2dbff18f0a5212))
* **core:** add `WorkflowDefinition.version` (a positive integer, defaulting to `1`) and a canonical content hash that excludes it, giving the invariant *content changed ⇒ version must be bumped*
* **core:** add `WorkflowRuntime.initialize()`, which snapshots every registered definition into `workflow_definitions` and throws `WorkflowDefinitionError` when a known version's stored content hash no longer matches. Idempotent, a no-op without a definition store, and invoked lazily by the first mutating operation
* **core:** stamp `definitionVersion` on instances at creation and on every transition, and on each history row with the version that governed it. Rows predating this release read as `null` and adopt the current version on their next transition
* **core:** add the `WorkflowDefinitionStore` persistence interface (optional on `WorkflowPersistenceProvider`) plus a `runDefinitionStoreConformance` suite in `@duraflows/core/testing`
* **core:** populate `WorkflowHistoryRecord.createdAt` on reads — previously the column was fetched and sorted on, then discarded before returning
* **pg,kysely:** implement `WorkflowDefinitionStore` and persist `definition_version` on both stores
* **nestjs:** call `runtime.initialize()` during module init, so a definition changed without a version bump fails application startup rather than the first workflow operation

### Notes

* Resolution behaviour is unchanged: every instance still executes the **currently registered** definition. The version stamp is provenance only — version-pinned execution is planned for a later release.
* Reading a multi-hop transition's history rows in the order they occurred requires `generateMigrationSql({ uuidStrategy: "uuidv7" })` (PostgreSQL 18+). See [docs/persistence.md](./docs/persistence.md).

## [4.1.0](https://github.com/camcima/duraflows/compare/v4.0.1...v4.1.0) (2026-08-15)

### Features

* **adapters:** add transaction timeout options and close audit findings ([#78](https://github.com/camcima/duraflows/issues/78)) ([7e58524](https://github.com/camcima/duraflows/commit/7e585240d463e8d211cfd657ef468beed4769048))

## [4.0.1](https://github.com/camcima/duraflows/compare/v4.0.0...v4.0.1) (2026-08-15)

### Bug Fixes

* **adapters:** throw WorkflowError from transaction-scoped store methods ([#73](https://github.com/camcima/duraflows/issues/73)) ([0b43ad2](https://github.com/camcima/duraflows/commit/0b43ad2a59ee3b42738cb9f4ffade655615dbdcd))

## [4.0.0](https://github.com/camcima/duraflows/compare/v3.1.0...v4.0.0) (2026-07-10)

### ⚠ BREAKING CHANGES

* **core:** ProcessExpiredWorkflowsResult gains a required `businessFailed` field.
* **core:** stricter input validation — `processExpiredWorkflows` `limit`, `getHistory` `limit`/`offset`, and the `WorkflowRuntime` `maxOnEnterDepth` option now throw `InvalidArgumentError` for non-positive or unsafe-integer values, and non-finite timeout durations now fail definition validation.
* **kysely:** KyselyTransactionContext.getTransaction() and .run() now require the owning Kysely instance (or bound transaction) as their first argument.
* **pg:** PgTransactionContext.getClient() and .run() now require the owning Pool as their first argument.

### Bug Fixes

* **core:** contain async onObserverError handler rejections ([5601550](https://github.com/camcima/duraflows/commit/5601550a75f7da8de522c3131135e2b4b84b6cde))
* **core:** contain throwing onObserverError handlers (AR-02) ([32b302c](https://github.com/camcima/duraflows/commit/32b302c1e00d457406b37b9af59acd16ba9eb6a5))
* **core:** reject NaN and infinite timeout durations (AR-04) ([431d3c5](https://github.com/camcima/duraflows/commit/431d3c5a5727ba1cf0f42bac8d08fdb535c35f95))
* **core:** report timeout on-enter business failures in batch result (AR-03) ([5ef087d](https://github.com/camcima/duraflows/commit/5ef087dce2f7f83bd26073fdbc4b9311bc8402e6))
* **core,nestjs:** validate limit/offset/maxOnEnterDepth at public boundaries (AR-05) ([4ac6690](https://github.com/camcima/duraflows/commit/4ac6690e3f631a2c8bf99c18c6a7ad6a81bcd779))
* **kysely:** scope transaction context to its Kysely instance (AR-01) ([c79b10e](https://github.com/camcima/duraflows/commit/c79b10e6767d0e477b371af9f3d96d222214d876))
* **pg:** do not mask transaction errors with ROLLBACK failures ([b2f058f](https://github.com/camcima/duraflows/commit/b2f058f3953f13d611c85808f14fb793a386187a))
* **pg:** scope transaction context to its Pool instance (AR-01) ([88e6673](https://github.com/camcima/duraflows/commit/88e6673f7b96f2f9647f87a354cd9b98b50af587))

## [3.1.0](https://github.com/camcima/duraflows/compare/v3.0.0...v3.1.0) (2026-06-23)

### Bug Fixes

* **deps:** upgrade @camcima/finita to v4 ([99c0464](https://github.com/camcima/duraflows/commit/99c04645c0a19a506dedbfb5c1dd00ca98823896))

## [3.0.0](https://github.com/camcima/duraflows/compare/v2.1.0...v3.0.0) (2026-06-23)

### ⚠ BREAKING CHANGES

* **deps:** pg (^8.13.0) is now a peerDependency of @duraflows/pg and kysely (^0.29.2) a peerDependency of @duraflows/kysely. Consumers already install both per the documented setup, so most projects need no change.
* **deps:** @nestjs/common, @nestjs/core, and @duraflows/core are now peerDependencies of the adapter packages; vitest is an optional peer of @duraflows/core (required only for @duraflows/core/testing). The unused pg peer of @duraflows/kysely was removed.

### Features

* **core:** surface validation warnings at registration time ([73aa15d](https://github.com/camcima/duraflows/commit/73aa15de0601e109bf12670ee286f36d2f02274a))
* **core:** warn about states unreachable from the initial state ([bf80428](https://github.com/camcima/duraflows/commit/bf80428382c8d35e89e42003d7d4f0b8ec156206))
* **nestjs:** map workflow domain errors to 404/409 via exception filter ([87d8db8](https://github.com/camcima/duraflows/commit/87d8db81918eef6e7cdae7a55049527c608f51d3))
* **core:** add WorkflowInstanceNotFoundError for typed not-found handling ([2944a3c](https://github.com/camcima/duraflows/commit/2944a3cf3b4dc277e9174125fb6ca39d7addf197))

### Bug Fixes

* **nestjs:** scope-aware command-resolution errors and log the real cause ([c72567d](https://github.com/camcima/duraflows/commit/c72567d20982345ecaebc34a823f19edde8ee0a7))
* **deps:** make pg and kysely peerDependencies of their adapters ([eaab37c](https://github.com/camcima/duraflows/commit/eaab37c9fee4262ad832a5b07582947c73441af8))
* **nestjs:** accept OptionalFactoryDependency in forRootAsync inject ([2ba9b30](https://github.com/camcima/duraflows/commit/2ba9b304084cee503dbdb35331029fcac3f91620))
* **core:** allocate collision-free mermaid node ids ([bf548cd](https://github.com/camcima/duraflows/commit/bf548cdb7ffd9276a8e4371f7be667032f006021))
* **core:** make deepFreeze cycle-safe for Maps and Sets ([2e3ed65](https://github.com/camcima/duraflows/commit/2e3ed6552ea22efcb23fb5072399cb43d3c735b5))
* **nestjs:** make exception filter platform-agnostic and log unmapped errors ([0b1774d](https://github.com/camcima/duraflows/commit/0b1774dfdd7a446695da0f4a6f54d3160d89b4ea))
* **core:** mark WorkflowExecutionContext.now readonly ([4ab843a](https://github.com/camcima/duraflows/commit/4ab843a4ff9086b2c985cb0c46cce6a193084e3e))
* exclude build cache and dead source maps from tarballs, add sideEffects flag ([d74fe39](https://github.com/camcima/duraflows/commit/d74fe3972f13224c4626c234ead3630a0d32e3a8))
* **nestjs:** clear error when a command provider is not singleton-scoped ([df31c72](https://github.com/camcima/duraflows/commit/df31c72ce14420cae745abe0229ff05167a1523b))
* **nestjs:** type-correlate forRootAsync inject tuple with factory params ([6428a9a](https://github.com/camcima/duraflows/commit/6428a9a7d7a1aec2c84101d7bbb040476dbf1adf))
* **core:** sanitize mermaid node ids and escape diagram labels ([e230ce9](https://github.com/camcima/duraflows/commit/e230ce95cf576d925980bb52377865e2f6eb9455))
* **core:** clone triggerMetadata into history, run no-onEnter create in a transaction ([80a095f](https://github.com/camcima/duraflows/commit/80a095f3dfdc89d9c4606bdc1081af09397e37fb))
* **adapters:** stable history ordering with uuid tie-breaker ([ab2f745](https://github.com/camcima/duraflows/commit/ab2f74582270d9f520deeb2c9654c7ff285a373d))
* **core:** make deepFreeze neutralize Map/Set mutators and freeze their entries ([a4c86db](https://github.com/camcima/duraflows/commit/a4c86db49391399a0a95df3e2a02de6d03f2fe07))
* **nestjs:** bound and type numeric query params, reject unknown fields ([6e385c9](https://github.com/camcima/duraflows/commit/6e385c9af36e0af146681355d25f8abb5ed0a59b))
* **deps:** reclassify framework and core packages as peerDependencies ([a917257](https://github.com/camcima/duraflows/commit/a9172579fecbf5ce48d5ae370ae65ab49341b63d))
* **pg:** ship sql/ migrations in the npm tarball and document the full migration set ([bd58fbb](https://github.com/camcima/duraflows/commit/bd58fbb196ada4db8d392a2147d956026b354e4b))

## [2.1.0](https://github.com/camcima/duraflows/compare/v1.1.0...v2.1.0) (2026-05-30)

### ⚠ BREAKING CHANGES

* **core:** @duraflows/core now depends on @camcima/finita ^3.0.0,
which requires Node.js >= 20. The duraflows error contract is unchanged:
WorkflowCompiler.compile() still throws WorkflowDefinitionError and
EventExecutor.execute() still throws WorkflowError / InvalidEventError /
CommandFailureError. Specific message text for "unknown target state",
"unknown error state", and "missing initial state" cases now originates
from ProcessBuilder.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>

### Features

* **core:** upgrade to @camcima/finita v3 ([ddfa91c](https://github.com/camcima/duraflows/commit/ddfa91c97667da21eba458dad59821f80ba39a45))
* improve type-safety and others minor changes ([#36](https://github.com/camcima/duraflows/issues/36)) ([d65993b](https://github.com/camcima/duraflows/commit/d65993b74455d38b142ff8d73ee02270d4f60eac))

### Bug Fixes

* **core:** merge target/error transitions when both lead to the same state ([8dbbf6b](https://github.com/camcima/duraflows/commit/8dbbf6bf204925519c504d45348ad3016c49ddab))

## [1.1.0](https://github.com/camcima/duraflows/compare/v1.0.0...v1.1.0) (2026-04-27)

### Features

* complete public guard API exports ([ceb79f8](https://github.com/camcima/duraflows/commit/ceb79f843518446e2401db46c886b2df82fde727))
* **core:** add guard types and widen outcome to include "guard-rejected" ([8238d47](https://github.com/camcima/duraflows/commit/8238d4713b3bded723d9478d2c7f7001cae1d2cf))
* **core:** add WorkflowGuardRegistry and InMemoryGuardRegistry ([19e16d6](https://github.com/camcima/duraflows/commit/19e16d6d9349cdf32df6c7b0f502ddcaeeee3491))
* **core:** eventExecutor evaluates guard before commands ([9f765cc](https://github.com/camcima/duraflows/commit/9f765cc7c43234314f96c04ee48f101b8f25f457))
* **core:** validate guard refs against knownGuardNames ([3196811](https://github.com/camcima/duraflows/commit/3196811fe2f82c115f062e2a7fa28f4f31945212))
* **core:** wire guardRegistry into WorkflowRuntime; persist rejections ([1843499](https://github.com/camcima/duraflows/commit/1843499b52b8c1bb5af123eca6be3634d50f5885))
* **nestjs:** add guards/guardRegistry options to WorkflowModule ([d9c248b](https://github.com/camcima/duraflows/commit/d9c248b4978a29ca4759a658a63479ccb9495e77))
* **pg:** persist guard-rejected outcome with rejected_by column ([b136672](https://github.com/camcima/duraflows/commit/b136672393dc2f79476998fc2b0ecbb6983b0535))

### Bug Fixes

* address copilot review feedback on event guards ([33040e2](https://github.com/camcima/duraflows/commit/33040e205cd012545fa612b057f5d51fc945bf4c))
* address final code-review blockers for event guards ([55bf4fd](https://github.com/camcima/duraflows/commit/55bf4fd0b93210b6323bb9e91f81c183d4e35669))
* **core:** apply Task 5 review fixes ([66db778](https://github.com/camcima/duraflows/commit/66db77856f9c6e92ae8f35af94481ea717fbf969))
* **core:** isolate guard's context.context from the persisted state ([3bb6369](https://github.com/camcima/duraflows/commit/3bb6369876692414b250b175ae98acf4315318b2))
* **kysely:** persist and read rejectedBy on history records ([91f7d4c](https://github.com/camcima/duraflows/commit/91f7d4c936bed22651a2d7f6c27fded4614f9498))
* **nestjs:** branch guard-name validation on guardRegistry, not guards ([324a165](https://github.com/camcima/duraflows/commit/324a1650428fb5f970eaad539e770909901064cb))
* **nestjs:** export WORKFLOW_GUARD_REGISTRY token from public index ([4c2bdef](https://github.com/camcima/duraflows/commit/4c2bdef7f18001b0c84650f6a9a052d2b6f095a9))
* update pnpm lockfile core version ([3cd5ea5](https://github.com/camcima/duraflows/commit/3cd5ea5531e3e4f5d438758b4ab3aea98c739208))

## [1.0.0](https://github.com/camcima/duraflows/compare/v0.5.1...v1.0.0) (2026-04-24)

### ⚠ BREAKING CHANGES

* **nestjs:** consumers who relied on implicit any typing for
useFactory args now get unknown[] by default. Either parameterize
forRootAsync<[ServiceA, ServiceB]>({ useFactory: (a, b) => ... })
or cast inside the factory.

Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>
* **nestjs:** WorkflowModuleAsyncOptions.observers has been removed.
Return observers from the useFactory's WorkflowModuleFactoryConfig instead.
forRoot's WorkflowModuleOptions.observers is unchanged.

### Features

* **core:** add aggregate outcome field to OnEnterChainResult ([c5efe67](https://github.com/camcima/duraflows/commit/c5efe67fa7eeebd105a439f2014c72f98ddcb056))
* **core:** add fromState, toState, transitionUuid to WorkflowExecutionContext type ([7008271](https://github.com/camcima/duraflows/commit/7008271d5d1f73f1e4b31584ebb3f0007b4b459f))
* **core:** add ObserverRegistry to WorkflowRuntime with addObserver method ([9624dd5](https://github.com/camcima/duraflows/commit/9624dd561ee506b78a25ed22a9a6d4ae9dbcb118))
* **core:** add ObserverRegistry with sequential fire and error containment ([e8a6a1a](https://github.com/camcima/duraflows/commit/e8a6a1a805318e9e9bb4a181fada3bba3f3cc88e))
* **core:** add optional bestEffort flag to WorkflowCommand interface ([db9dbba](https://github.com/camcima/duraflows/commit/db9dbba18ae448ec17b234b0b65a9c079fa1a7ab))
* **core:** add optional onObserverError handler on runtime options ([031fb10](https://github.com/camcima/duraflows/commit/031fb10f91b13cc9948b6354c3411ca32a4f9a4b))
* **core:** allow best-effort commands to fail without aborting transition ([6450e87](https://github.com/camcima/duraflows/commit/6450e872aa76f4d9b71b17915a0cfd2bd7c12d22))
* **core:** allow command-only and failure-only events (optional targetState) ([7bbaf1a](https://github.com/camcima/duraflows/commit/7bbaf1a300619a38e2464152511d7463b37f0a6c))
* **core:** collect post-commit observer events in triggerEvent and onEnter chain ([da1b606](https://github.com/camcima/duraflows/commit/da1b606e38b70f9cec98792fa09edbe544a0b323))
* **core:** deep-clone and deep-freeze definitions on register ([16b0829](https://github.com/camcima/duraflows/commit/16b0829d68f386d15282dd382641fca8adb52446))
* **core:** expose WorkflowCommandRef.metadata to commands via ctx.commandMetadata ([4acef2b](https://github.com/camcima/duraflows/commit/4acef2bb35de862f06b11a9236a60a065c227300))
* **core:** fire observer events for createInstance initial state entry ([9747800](https://github.com/camcima/duraflows/commit/9747800bfe34c1c4d5e1ce498db4258ab6440a1d))
* **core:** fire observer events on timeout-driven transitions ([56fd399](https://github.com/camcima/duraflows/commit/56fd399e24490ecdf5cdc3232b929ac52fdb522f))
* **core:** introduce WorkflowObserver and StateEnterEvent types ([79fe178](https://github.com/camcima/duraflows/commit/79fe178604385c279f2507a3121e09a582decc8a))
* **core:** populate context transition fields in createInstance for initial onEnter ([d9eb4a4](https://github.com/camcima/duraflows/commit/d9eb4a47941ef9f3ed0ff058d9efcc2bcde2c815))
* **core:** populate context transition fields in processTimeoutEvent ([84acb84](https://github.com/camcima/duraflows/commit/84acb841b633afd09f6bad7b3ae781803a6f45d5))
* **core:** populate fromState/toState/transitionUuid in triggerEvent context ([1fce60f](https://github.com/camcima/duraflows/commit/1fce60fe415eda72f59cdf039e446da4cd34f167))
* **core:** re-export observer types and ObserverRegistry from package barrel ([ba43613](https://github.com/camcima/duraflows/commit/ba4361359967ac4acc69d2df9430fb7e742212bd))
* **core:** regenerate transitionUuid per onEnter hop and update from/toState ([0321ebf](https://github.com/camcima/duraflows/commit/0321ebfcad045f1e86ede798ddf948ac74e2b4ec))
* **core:** strengthen persistence contract with JSDoc and shared conformance tests ([71d7b0f](https://github.com/camcima/duraflows/commit/71d7b0f1f79f1390f65a73b6da296cf4bebd87dd))
* **nestjs:** forward optional observers from WorkflowModule to runtime ([c9694b5](https://github.com/camcima/duraflows/commit/c9694b55f5fad2d80b7b727461ae82f9e8961b40))
* **nestjs:** move forRootAsync observers into factory config; re-export types ([f7b4817](https://github.com/camcima/duraflows/commit/f7b4817026bd6bbfc6901c63666af5a5d9cdcbc2))

### Bug Fixes

* add @types/node devDep and override undici for pnpm strict resolution ([5c98923](https://github.com/camcima/duraflows/commit/5c98923ecea1e477428c1e27c1604b2d2cd7cef6))
* **ci:** pin pnpm to 9.15.0 and override basic-ftp to clear CVEs ([af82390](https://github.com/camcima/duraflows/commit/af8239059f442c69f19873718fd59cb1d1d95f90))
* **core:** aggregate triggerEvent outcome from chain outcome not last command result ([941bd1a](https://github.com/camcima/duraflows/commit/941bd1afb5b059d411782af79b520f73ff6719ec))
* **core:** count processed only when timeout event actually fires ([213a9b5](https://github.com/camcima/duraflows/commit/213a9b54743ccc416cb9048a97b5391b9e70930c))
* **core:** deep-clone context and metadata at runtime boundaries ([2f559ba](https://github.com/camcima/duraflows/commit/2f559baf58c650b44c2a0c4138aed7b3971dc4c4))
* **core:** deep-clone metadata and triggerMetadata in execution context ([05834b9](https://github.com/camcima/duraflows/commit/05834b941796f6e7576d985a5c7928be386c776c))
* **core:** deep-clone observer snapshots to avoid freezing live instance state ([88f4d4c](https://github.com/camcima/duraflows/commit/88f4d4cbe4a475f5a7c80369ba3752c6ee2fab8d))
* **core:** per-instance transactions in processExpiredWorkflows for isolation ([6c00dc6](https://github.com/camcima/duraflows/commit/6c00dc64ca778ab84f19a49e22cfa49e9a4b4e62))
* **core:** register onEnter.errorState targets in finita process graph ([f069770](https://github.com/camcima/duraflows/commit/f0697701d8cc066e9dbed00e7f22dab05db19eee))
* **core:** relax deepFreeze signature to accept WorkflowDefinition without double-cast ([c869f5d](https://github.com/camcima/duraflows/commit/c869f5d2af626ad361592d33454bb5746512e2cf))
* **core:** resolve timeout eventName from freshly-locked instance state ([30d7f73](https://github.com/camcima/duraflows/commit/30d7f7368f7fa4d3fe15aeb2e609822f50cdf15b))
* **core:** share per-hop transitionUuid between onEnter commands and observer events ([0405a3b](https://github.com/camcima/duraflows/commit/0405a3b61385320851dea4d979c3a95443f4a757))
* **core:** store serializable {name,message,stack} for best-effort thrown errors ([814e841](https://github.com/camcima/duraflows/commit/814e841fc2fac2b058290697da1461984a93bc39))
* **core:** uuid identifies a state entry; first onEnter hop reuses caller uuid ([d46bbae](https://github.com/camcima/duraflows/commit/d46bbaef4ee6877a9897142fb82d29bd1c4c1eb0))
* **kysely:** align @duraflows/core dep range with package version (0.5.1) ([1104e7c](https://github.com/camcima/duraflows/commit/1104e7ccbd03a1feb55479d6b8f25d11f0693355))
* **pg:** make migration 002 idempotent for fresh and legacy schemas ([35358a6](https://github.com/camcima/duraflows/commit/35358a6215aed0783d5b3b4af3311fe502361f53))
* **pg:** remove metadata_json from UPDATE — metadata is write-once ([b638a7c](https://github.com/camcima/duraflows/commit/b638a7cd2c06e5fa50e35aa66d715b836de56604))

### Code Refactoring

* **nestjs:** make WorkflowModuleAsyncOptions generic over factory args ([d60d67f](https://github.com/camcima/duraflows/commit/d60d67fa53f5fa1f1da2420335d65a73b59f76e5))

## [Unreleased]

### Features

- add `WorkflowObserver`, `StateEnterEvent`, and `ObserverRegistry` to `@duraflows/core` — post-commit, at-most-once, sequential, error-contained ([79fe178](https://github.com/camcima/duraflows/commit/79fe178604385c279f2507a3121e09a582decc8a))
- attach `ObserverRegistry` to `WorkflowRuntime` and fire events on `triggerEvent`, `createInstance`, and timeout-driven transitions ([9624dd5](https://github.com/camcima/duraflows/commit/9624dd561ee506b78a25ed22a9a6d4ae9dbcb118))
- re-export `WorkflowObserver`, `StateEnterEvent`, and `ObserverRegistry` from `@duraflows/core` barrel ([ba43613](https://github.com/camcima/duraflows/commit/ba4361359967ac4acc69d2df9430fb7e742212bd))
- accept optional `observers` array in `WorkflowModule.forRoot` and forward to runtime ([c9694b5](https://github.com/camcima/duraflows/commit/c9694b55f5fad2d80b7b727461ae82f9e8961b40))
- add `fromState`, `toState`, and `transitionUuid` to `WorkflowExecutionContext` — UUID identifies the state entry and is shared across all onEnter hops for that entry ([7008271](https://github.com/camcima/duraflows/commit/7008271d5d1f73f1e4b31584ebb3f0007b4b459f))
- add `bestEffort?: boolean` flag to `WorkflowCommand` — fire-and-forget commands whose failures don't abort the chain ([db9dbba](https://github.com/camcima/duraflows/commit/db9dbba18ae448ec17b234b0b65a9c079fa1a7ab))
- add `outcome: "success" | "failure"` aggregate field to `OnEnterChainResult` ([c5efe67](https://github.com/camcima/duraflows/commit/c5efe67fa7eeebd105a439f2014c72f98ddcb056))
- register `onEnter.errorState` targets in the finita process graph so events can be triggered from error-recovery states ([f069770](https://github.com/camcima/duraflows/commit/f0697701d8cc066e9dbed00e7f22dab05db19eee))
- allow command-only and failure-only events (optional `targetState`) — event must still define at least one of `targetState`, `errorState`, or `commands` ([7bbaf1a](https://github.com/camcima/duraflows/commit/7bbaf1a300619a38e2464152511d7463b37f0a6c))
- add optional `onObserverError` handler on `WorkflowRuntimeOptions` and NestJS module config — replaces the hard-coded `console.warn` fallback so observer failures can be routed to a structured logger ([031fb10](https://github.com/camcima/duraflows/commit/031fb10f91b13cc9948b6354c3411ca32a4f9a4b))
- deep-clone and deep-freeze workflow definitions on register — post-registration caller mutations can no longer corrupt stored definitions ([16b0829](https://github.com/camcima/duraflows/commit/16b0829d68f386d15282dd382641fca8adb52446))
- expose `WorkflowCommandRef.metadata` to commands via `WorkflowExecutionContext.commandMetadata` (deep-cloned and frozen per command) ([4acef2b](https://github.com/camcima/duraflows/commit/4acef2bb35de862f06b11a9236a60a065c227300))
- strengthen persistence contract with JSDoc distinguishing transactional-only methods and ship `@duraflows/core/testing` subpath export with `runInstanceStoreConformance` for adapter conformance tests ([71d7b0f](https://github.com/camcima/duraflows/commit/71d7b0f1f79f1390f65a73b6da296cf4bebd87dd))

### Bug Fixes

- `triggerEvent` now derives its outcome from `eventResult.outcome` and `onEnterChain.outcome` instead of the last command result — fixes false failures when a best-effort command is last, and surfaces earlier failures ([941bd1a](https://github.com/camcima/duraflows/commit/941bd1afb5b059d411782af79b520f73ff6719ec))
- observer event snapshots (`context`, `metadata`, `triggerMetadata`) are deep-cloned before freezing — live instance state is no longer frozen as a side effect ([88f4d4c](https://github.com/camcima/duraflows/commit/88f4d4cbe4a475f5a7c80369ba3752c6ee2fab8d))
- execution-context `metadata` and `triggerMetadata` are deep-cloned before freezing — caller-owned nested objects no longer get frozen as a side effect ([05834b9](https://github.com/camcima/duraflows/commit/05834b941796f6e7576d985a5c7928be386c776c))
- best-effort thrown errors are stored as serializable `{ name, message, stack }` — survives JSON persistence without crashing on circular references or BigInt values ([814e841](https://github.com/camcima/duraflows/commit/814e841fc2fac2b058290697da1461984a93bc39))
- `processExpiredWorkflows` uses per-instance transactions — a failing instance's rollback no longer corrupts other instances or fires observer events for partial state changes ([6c00dc6](https://github.com/camcima/duraflows/commit/6c00dc64ca778ab84f19a49e22cfa49e9a4b4e62))
- `processExpiredWorkflows` resolves the timeout event name from the freshly-locked instance state — concurrent state transitions between `findExpired` and `lockByUuid` no longer cause stale timeout events to fire ([30d7f73](https://github.com/camcima/duraflows/commit/30d7f7368f7fa4d3fe15aeb2e609822f50cdf15b))
- `processExpiredWorkflows.processed` counter only increments when a timeout event actually fires — skipped and cleared cases no longer inflate the metric ([213a9b5](https://github.com/camcima/duraflows/commit/213a9b54743ccc416cb9048a97b5391b9e70930c))
- `transitionUuid` is shared between onEnter commands and observer events within the same hop — observer events now report the same UUID as the command context ([0405a3b](https://github.com/camcima/duraflows/commit/0405a3b61385320851dea4d979c3a95443f4a757))
- first onEnter hop reuses the caller's `transitionUuid`; subsequent hops get fresh UUIDs — UUID correctly identifies a state entry boundary ([d46bbae](https://github.com/camcima/duraflows/commit/d46bbaef4ee6877a9897142fb82d29bd1c4c1eb0))
- deep-clone context and metadata at runtime boundaries — state-defined nested context from `WorkflowDefinition.states[...].context` is no longer aliased into live instance state, so commands mutating `instance.context.nested` no longer corrupt definition defaults ([2f559ba](https://github.com/camcima/duraflows/commit/2f559baf58c650b44c2a0c4138aed7b3971dc4c4))
- make migration `002_replace_trigger_with_metadata.sql` idempotent — fresh installs skip the legacy column replacement body; legacy installs still migrate `triggered_by_type`/`triggered_by_uuid` to `trigger_metadata_json` ([35358a6](https://github.com/camcima/duraflows/commit/35358a6215aed0783d5b3b4af3311fe502361f53))
- align `@duraflows/core` dependency range in `@duraflows/kysely` to `^0.5.1` (was stale at `^0.3.0`) ([1104e7c](https://github.com/camcima/duraflows/commit/1104e7ccbd03a1feb55479d6b8f25d11f0693355))
- remove `metadata_json` from `UPDATE` in `@duraflows/pg` and `@duraflows/kysely` instance stores — enforces the documented immutability of `metadata` after creation ([b638a7c](https://github.com/camcima/duraflows/commit/b638a7cd2c06e5fa50e35aa66d715b836de56604))
- relax `deepFreeze` generic signature so `WorkflowDefinition` no longer needs a double cast at the registration site ([c869f5d](https://github.com/camcima/duraflows/commit/c869f5d2af626ad361592d33454bb5746512e2cf))

### Documentation

- add `@duraflows/kysely` to the root `README.md` package list and adapter comparison ([d61253f](https://github.com/camcima/duraflows/commit/d61253f7851c0647854d6f5a807a8d1b15cfaac8))
- add changelog and expanded `docs/core-runtime.md`, `docs/error-handling.md`, `docs/nestjs-integration.md` covering observers, `bestEffort`, context transition fields, `outcome` aggregation, and the NestJS observer breaking change ([99fe14d](https://github.com/camcima/duraflows/commit/99fe14da31d65ceb1dffbbaba6d0bf98b4b6f20d))
- add npm discovery metadata (`description`, `keywords`, `author`, `homepage`, `repository`, `bugs`) to every `@duraflows/*` package and fix a missing `@duraflows/kysely` dep-range update in `.release-it.json`'s `before:bump` hook ([dbe5aa0](https://github.com/camcima/duraflows/commit/dbe5aa030e6092428aa0296c92315a0a095ac30e))

### BREAKING CHANGES

- `WorkflowModuleAsyncOptions.observers` field removed — pass observers inside the `WorkflowModuleFactoryConfig` returned by `useFactory` instead; `forRoot` (sync) is unchanged ([f7b4817](https://github.com/camcima/duraflows/commit/f7b4817026bd6bbfc6901c63666af5a5d9cdcbc2))
- `WorkflowModuleAsyncOptions` is now generic over factory args (`<TArgs extends unknown[] = unknown[]>`); consumers who relied on implicit `any` typing for `useFactory` args now receive `unknown[]` by default. Either parameterize `forRootAsync<[ServiceA, ServiceB]>({ ... })` or cast inside the factory ([d60d67f](https://github.com/camcima/duraflows/commit/d60d67fa53f5fa1f1da2420335d65a73b59f76e5))
- `WorkflowService` constructor now takes a single `WorkflowRuntime` argument instead of the previous `(runtime, instanceStore, historyStore)` triple — queries delegate to runtime methods. Invisible under normal NestJS DI usage; affects only consumers who manually instantiate `WorkflowService` outside the container ([9787a0c](https://github.com/camcima/duraflows/commit/9787a0cbcf70cb2d56dfe9f3d91836d039c20b87))

> This release includes breaking changes; the next version will be **0.6.0**.

## [0.5.1](https://github.com/camcima/duraflows/compare/v0.5.0...v0.5.1) (2026-04-06)

## [0.5.0](https://github.com/camcima/duraflows/compare/v0.4.0...v0.5.0) (2026-04-06)

### Bug Fixes

* override path-to-regexp to ^8.4.0 (CVE fix) ([cc86be5](https://github.com/camcima/duraflows/commit/cc86be5442d354f3677d5c7255c3f59b897fddac))

## [0.4.0](https://github.com/camcima/duraflows/compare/v0.3.0...v0.4.0) (2026-04-04)

### Features

- **kysely:** add factory functions and complete barrel exports ([adb047a](https://github.com/camcima/duraflows/commit/adb047a75f96a39baf7c17847477d795132f3ce0))
- **kysely:** add KyselyTransactionContext with AsyncLocalStorage ([bd6b169](https://github.com/camcima/duraflows/commit/bd6b169834838b64a44608ce9ccb4e078cf86c93))
- **kysely:** add KyselyTransactionRunner with re-entrancy support ([43147ae](https://github.com/camcima/duraflows/commit/43147aed4a98e25925ca175c8af55630f7a3416b))
- **kysely:** add KyselyWorkflowHistoryStore ([d57d489](https://github.com/camcima/duraflows/commit/d57d4896d414e4233cd536716ac80ee4812a6319))
- **kysely:** add KyselyWorkflowInstanceStore ([568c257](https://github.com/camcima/duraflows/commit/568c257bbe32cc4fbad0ad417a301cccd76e7ca0))
- **kysely:** add WorkflowDatabase type definitions ([6c20027](https://github.com/camcima/duraflows/commit/6c200272bf220c7f113a647fb8ec7bbabf8c4ffd))
- **kysely:** scaffold @duraflows/kysely package ([58557f6](https://github.com/camcima/duraflows/commit/58557f67058102fe2d96212d50d34575c2a27c43))

### Bug Fixes

- **kysely:** accept intersection-typed Kysely instances and fix uuid column type ([e5577f6](https://github.com/camcima/duraflows/commit/e5577f65c7ecc0843070159366a6f5a0f417fd0a))

## [0.3.0](https://github.com/camcima/duraflows/compare/v0.2.0...v0.3.0) (2026-04-04)

### Features

- add CommonJS dual-publish support ([f331cc9](https://github.com/camcima/duraflows/commit/f331cc9e580765d0dd9639c892378656675be6eb))
- add mermaid diagram generation from workflow definitions ([9b37d33](https://github.com/camcima/duraflows/commit/9b37d33045002b1925285e77336ce4a33f432139))
- refine mermaid diagram visual design and add documentation ([cd8e8bf](https://github.com/camcima/duraflows/commit/cd8e8bf262f428ff252e1bda7f78c150c97c0447))

### Bug Fixes

- correct copyright year in LICENSE to 2026 ([6c6d2ca](https://github.com/camcima/duraflows/commit/6c6d2ca14384da56282c14d4576ad680dba1ed1b))
- replace Font Awesome icons with emojis for GitHub compatibility ([96eac35](https://github.com/camcima/duraflows/commit/96eac3546b910faaf26a601557162755a9ed68c7))

## [0.2.0](https://github.com/camcima/duraflows/compare/v0.1.0...v0.2.0) (2026-03-30)

### Bug Fixes

- remove stale @duraflows/core@0.0.2 nested in nestjs package ([60d3682](https://github.com/camcima/duraflows/commit/60d36828efc953f6a3a6efcd400dd9cc08e8319a))

## [0.1.0](https://github.com/camcima/duraflows/compare/v0.0.2...v0.1.0) (2026-03-30)

### Features

- add WorkflowHandle thin-proxy pattern ([c1fd11b](https://github.com/camcima/duraflows/commit/c1fd11b925058a493faa80412a4827042a81bc99))

## [0.0.2](https://github.com/camcima/duraflows/compare/v0.0.1...v0.0.2) (2026-03-28)

## 0.0.1 (2026-03-28)
