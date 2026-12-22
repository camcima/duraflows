# Core Runtime API

For opt-in command checkpoints, worker retries and recovery across process restarts, see [Durable command progress](durable-execution.md). The single-transaction behavior described below applies to synchronous `triggerEvent()` calls.

The `@duraflows/core` package provides the framework-agnostic workflow runtime, types, validation, compilation, and execution engine.

## WorkflowRuntime

The main entry point for all workflow operations.

```ts
import { WorkflowRuntime } from '@duraflows/core';
```

### Constructor

```ts
new WorkflowRuntime(options: WorkflowRuntimeOptions)
```

**WorkflowRuntimeOptions:**

| Property             | Type                          | Description                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `definitionRegistry` | `WorkflowDefinitionRegistry`  | Registry of workflow definitions                                                                                                                                                                                                                                                                                                                                                               |
| `commandRegistry`    | `WorkflowCommandRegistry`     | Registry of command handlers                                                                                                                                                                                                                                                                                                                                                                   |
| `instanceStore`      | `WorkflowInstanceStore`       | Persistence for workflow instances                                                                                                                                                                                                                                                                                                                                                             |
| `historyStore`       | `WorkflowHistoryStore`        | Persistence for history records                                                                                                                                                                                                                                                                                                                                                                |
| `transactionRunner`  | `WorkflowTransactionRunner`   | Transaction management                                                                                                                                                                                                                                                                                                                                                                         |
| `clock`              | `WorkflowClock`               | Clock for timestamps (injectable for testing)                                                                                                                                                                                                                                                                                                                                                  |
| `maxOnEnterDepth`    | `number`                      | Maximum depth for onEnter auto-transition chains (default: 10)                                                                                                                                                                                                                                                                                                                                 |
| `timeoutRetry`       | `WorkflowTimeoutRetryOptions` | How `processExpiredWorkflows()` retries an instance whose timeout processing fails: `{ initialDelayMs?: 60000, maxDelayMs?: 3600000, maxAttempts?: 10 }`. Delays double from `initialDelayMs` up to `maxDelayMs`; after `maxAttempts` consecutive failures the instance is parked. Delays are capped at `MAX_TIMEOUT_MS` (1e15 ms). See [Retries and parking](#retries-and-parking).           |
| `observers`          | `readonly WorkflowObserver[]` | Optional observers notified post-commit on every state entry                                                                                                                                                                                                                                                                                                                                   |
| `onObserverError`    | `ObserverErrorHandler`        | Optional handler called with `(error, observer, event)` when an observer throws; default logs via `console.warn`. See [Observers](#observers).                                                                                                                                                                                                                                                 |
| `guardRegistry`      | `WorkflowGuardRegistry`       | Optional registry of guard implementations; required when any workflow definition references a `guard`                                                                                                                                                                                                                                                                                         |
| `definitionStore`    | `WorkflowDefinitionStore`     | Optional store for definition snapshots; when present, `initialize()` syncs registered definitions into it, enforces the version-bump guard, and activates version pinning. Omit to leave definition versioning inert.                                                                                                                                                                         |
| `onUnresolvable`     | `"fail" \| "warn"`            | What `initialize()` does when a stored definition version that still has active instances references an unregistered command or guard, or is structurally invalid: `"fail"` (default) throws `WorkflowDefinitionError`; `"warn"` logs it with `console.warn` and continues. Only runs when a `definitionStore` is configured. See [Startup executability check](#startup-executability-check). |

### initialize()

Syncs registered workflow definitions into the configured `definitionStore`, enforces the version-bump guard, and (with a `definitionStore`) runs the startup executability check.

```ts
async initialize(): Promise<void>
```

**Behavior:**

1. For each definition in the `definitionRegistry`, computes its content hash and calls `definitionStore.ensure()`, which inserts a snapshot for that `(workflowName, version)` if one doesn't already exist, or returns the existing one untouched.
2. Compares the returned snapshot's stored content hash against the freshly computed one. A mismatch means a known version was re-registered with different content.
3. With a `definitionStore` configured, runs the [startup executability check](#startup-executability-check).
4. No-ops entirely when the runtime was constructed without a `definitionStore` — definition versioning (both the version-bump guard and pinning) is inert in that case.

_(v7.1.0)_ `initialize()` is really two cached steps -- the definition sync, then the executability check -- each idempotent and cached separately. [`migrateInstances()`](#migrateinstances) awaits only the sync, not the check: a failing check caused by instances stuck on an old version is exactly what migration fixes, so it must not block on that same check. Every other operation (`createInstance()`, `triggerEvent()`, `processExpiredWorkflows()`, `rearmTimeout()`) still awaits both, calling `initialize()` itself, unchanged from before.

That split only helps once `migrateInstances()` itself gets to run, though. Your own boot sequence's `await runtime.initialize()` call (or the NestJS module's, see [Startup Validation](./nestjs-integration.md#startup-validation)) awaits both steps, so `onUnresolvable: "fail"` (the default) still stops the app from starting -- and `migrateInstances()` is never reached through it. Either run the migration from a one-off script that builds its own `WorkflowRuntime` against the same persistence, definitions and **observers** as the app and calls `migrateInstances()` without calling `initialize()` first -- passing the app's own observers means audit and projection observers still see the `$migrated` events -- or deploy temporarily with `onUnresolvable: "warn"`, migrate, then restore `"fail"`.

Idempotent and safe to call repeatedly or concurrently: the first call starts the sync and every caller — concurrent or later — shares that same in-flight (or already-settled) result, so definitions are synced once. A **failed** sync is not cached — the next call to `initialize()` retries from scratch rather than replaying the failure. A sync can still run inside a caller's transaction and be rolled back with it; that is safe, because every write that stamps an instance with a new definition version — `createInstance`, a legacy or `"latest"`-policy instance adopting the latest version, a migration — also writes that version's snapshot (with the version-bump check) in the same transaction. An instance row therefore never commits without its version's snapshot, whoever owns the transaction. The executability check is cached independently of the sync. Calling `initialize()` always repeats a failed check; the operations that run it lazily reuse the failure for 5 seconds, so a misconfigured process does not query the database on every request. `migrateInstances()` and `cancelExecution()` clear a cached failure, because they can resolve it.

Calling it explicitly is optional: `createInstance()`, `triggerEvent()`, `processExpiredWorkflows()`, and `rearmTimeout()` each call `initialize()` first, so the sync also happens lazily on whichever of them runs first. Calling it explicitly at boot is still recommended — the NestJS module does this automatically (see [Startup Validation](./nestjs-integration.md#startup-validation)) — because it makes a version-bump violation, or an unresolvable stored version, fail application startup instead of surfacing unpredictably at runtime: since a failed `initialize()` is retried on the next call, a lazily-run failure fails every one of those operations, for every workflow, until it is fixed.

**Throws:**

- `WorkflowDefinitionError` — a known `(workflowName, version)` pair's stored content hash differs from the registered definition's, meaning the definition's content changed without its `version` being bumped.
- `WorkflowDefinitionError` — (with `onUnresolvable: "fail"`, the default) a stored definition version that still has active instances references a command or guard that is not registered, or its snapshot is structurally invalid. See [Startup executability check](#startup-executability-check).

**Example:**

```ts
await runtime.initialize(); // recommended at boot, before serving traffic
```

#### Startup executability check

Runs at the end of `initialize()`, after the definition sync, only when a `definitionStore` is configured. For each registered workflow, it lists every stored version (`definitionStore.listVersions(name)`) and, for each version that still has active instances (counted exactly as `listDefinitionVersions` counts them: non-terminal instances stamped with the version and, with an `executionStore`, instances owning a pending, running or parked durable execution captured under it), checks that every command and guard it references is registered and that the snapshot is structurally valid (the same `WorkflowValidator` structure check a pinned instance's snapshot gets when it is loaded — e.g. a 6.x snapshot with a `$`-prefixed event name fails it). Without a `guardRegistry` configured, every guard reference counts as missing.

Instances of a workflow whose registered definition has `versionPolicy: "latest"` never execute a stored snapshot, but a [durable execution](./durable-execution.md) runs the definition it captured at enqueue. So for a "latest" workflow, only versions that unfinished (pending, running or parked) durable executions captured are checked, and only their commands: recovery never evaluates a guard, which ran once at enqueue. Such entries are labeled with the execution count, e.g. `version 2 (1 unfinished durable execution) references unregistered commands [chargeLegacy]`. Without an `executionStore`, or with a custom one that lacks the optional `countUnfinishedExecutionsUsingDefinition`, "latest" workflows are skipped entirely, as before.

If anything is unresolvable, one message lists every offending workflow, version, active-instance count, the missing command/guard names and any validation errors, e.g.:

```
Workflow "order": version 3 (12 active instances) references unregistered commands [chargeLegacy], guards [isVip]; Workflow "invoice": version 1 (1 active instance) is invalid: Event names starting with "$" are reserved
```

- `onUnresolvable: "fail"` (the default) throws `WorkflowDefinitionError` — the first offending workflow's name is on the error, the message lists all of them.
- `onUnresolvable: "warn"` logs the message with `console.warn` and continues.

Without an explicit `initialize()` at boot, the check runs lazily, and a `"fail"` fails every `createInstance()`, `triggerEvent()`, `processExpiredWorkflows()`, and `rearmTimeout()` call — for every workflow, not just the offending one — until it is fixed. The NestJS module calls `initialize()` during module init.

A malformed stored row -- e.g. a `definition_json` without `states`, or with a `null` state -- is reported as invalid like any other (`version 1 (1 active instance) is invalid: states must be an object`), so `onUnresolvable: "warn"` downgrades it to a warning. Its snapshot is validated before anything else reads it. When counting its active instances, a state that is not a well-formed object is never treated as terminal, so instances resting in one still count; a malformed version with no instances at all is skipped like any other drained version.

Legacy (`definitionVersion: null`) instances resolve the in-code definition (validated at registration), so they are never counted. Workflows removed from code entirely aren't covered — their names are unknown to the runtime, and their instances fail as they do today.

### Which definition governs

| Operation                         | Resolution                                                                                                                 |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `createInstance()`                | Always the latest registered definition.                                                                                   |
| `triggerEvent()`                  | The instance's pinned version, loaded from the store if it differs from the latest; the latest under `"latest"`.           |
| `processExpiredWorkflows()` sweep | Same as `triggerEvent()`, resolved per instance inside its own transaction, so a mixed-version batch is handled correctly. |
| `getAvailableEvents()`            | Same as `triggerEvent()`.                                                                                                  |

Each operation on an instance pinned to an older version does one `definitionStore.findByNameAndVersion()` read: the row is re-read on every resolution, and the compiled copy is reused only while its content hash matches.

Under `versionPolicy: "latest"`, an instance whose current state is missing from the latest definition throws `IncompatibleDefinitionError` instead of resolving. A sweep resolution failure (a missing or invalid snapshot, or `IncompatibleDefinitionError`) is treated as an infrastructure failure like any other timeout failure: it goes through the sweep's [retry/parking](#retries-and-parking) mechanism rather than aborting the batch. In `triggerEvent()` and `getAvailableEvents()`, the error propagates to the caller. See [Definition versions](./workflow-definitions.md#definition-versions) for the full pinning model.

### createInstance()

Creates a new workflow instance at the initial state.

```ts
async createInstance(input: CreateWorkflowInstanceInput): Promise<WorkflowInstance>
```

**Parameters:**

| Property          | Type                      | Required | Description                                                                                                                                           |
| ----------------- | ------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflowName`    | `string`                  | Yes      | Must match a registered workflow definition                                                                                                           |
| `context`         | `Record<string, unknown>` | No       | Initial mutable context data. Merged with state-defined context on entry. See [Context and Metadata](./workflow-definitions.md#context-and-metadata). |
| `metadata`        | `Record<string, unknown>` | No       | Immutable identity labels (e.g., `{ orderId: "..." }`). Never modified after creation.                                                                |
| `triggerMetadata` | `Record<string, unknown>` | No       | Optional metadata about who/what created the instance                                                                                                 |

**Behavior:**

First, `context`, `metadata` or `triggerMetadata` that PostgreSQL `jsonb` cannot store -- a NUL character or an unpaired UTF-16 surrogate in any key or string value at any depth, or a value `JSON.stringify` cannot serialize (a cycle, a BigInt) -- throws `InvalidArgumentError` before any write or `onEnter` command. See [Storable input](#storable-input). Then:

1. Resolves the workflow definition from the registry (already validated and compiled at registration time)
2. Seeds context from the initial state's defaults first, then merges `input.context` on top (user input wins)
3. Computes timeout deadline for the initial state (if applicable)
4. Inside a transaction, writes the definition version's snapshot to the `definitionStore` (when one is configured) with the version-bump check, so the instance never commits without it -- a content change without a version bump can therefore throw `WorkflowDefinitionError` here, not only from `initialize()`
5. Persists via `instanceStore.create()`, in the same transaction
6. If the initial state has an `onEnter` definition, processes the onEnter chain (runs inside a transaction). See [onEnter](./workflow-definitions.md#workflowonenterdefinition).

**Returns:** The created `WorkflowInstance` (reflecting the final state after any onEnter chain).

**Example:**

```ts
const instance = await runtime.createInstance({
  workflowName: 'order',
  metadata: { orderId: 'ORD-123', customerId: 'CUST-456' },
});

console.log(instance.uuid); // "a1b2c3d4-..."
console.log(instance.currentState); // "new"
console.log(instance.version); // 0
```

### triggerEvent()

Triggers an event on a workflow instance, executing commands and transitioning state.

```ts
async triggerEvent(input: TriggerWorkflowEventInput): Promise<WorkflowExecutionResult>
```

**Parameters:**

| Property               | Type                      | Required | Description                                          |
| ---------------------- | ------------------------- | -------- | ---------------------------------------------------- |
| `workflowInstanceUuid` | `string`                  | Yes      | The instance to trigger the event on                 |
| `eventName`            | `string`                  | Yes      | Must be a valid event on the current state           |
| `subject`              | `unknown`                 | No       | Domain entity passed to command handlers             |
| `triggerMetadata`      | `Record<string, unknown>` | No       | Optional metadata about who/what triggered the event |

**Behavior:**

First, before any store call, an invalid idempotency key or fingerprint, a NUL character in `eventName`, or `triggerMetadata` that PostgreSQL `jsonb` cannot store throws `InvalidArgumentError` -- so such input never reaches the idempotency reservation or a command. See [Storable input](#storable-input). Then:

1. Runs inside `transactionRunner.runInTransaction()`
2. Locks the instance via `instanceStore.lockByUuid()` (row-level lock)
3. Builds `WorkflowExecutionContext` with the instance's `context` (mutable copy) and `metadata` (frozen)
4. Validates event exists on current state (`InvalidEventError` if not)
5. Executes commands sequentially (fail-fast). Commands can read/write `context` and read `metadata`.
6. Determines outcome (`"success"` or `"failure"`)
7. Triggers finita state transition via compiled process
8. Persists context: command mutations first, then new state's `context` merged on top (state context wins). An event without a `targetState` that succeeds stays in its state without re-entering it, so that state's `context` is not merged again. See [Context](./workflow-definitions.md#context-and-metadata).
9. Updates instance (state, version++, context, timeout deadline)
10. Appends history record
11. If the new state has an `onEnter` definition, processes the onEnter chain (each hop updates the instance, appends a history record with `eventName: "onEnter"` and `triggerMetadata: { source: "onEnter" }`, and merges context). Each hop is applied before the next state's `onEnter` commands run, so they see that state's context; a state's own `onEnter` command writes win over its declared `context`. See [onEnter](./workflow-definitions.md#workflowonenterdefinition).
12. Returns the final landing state (after any onEnter hops)
13. Commits transaction

**Returns:**

```ts
interface WorkflowExecutionResult {
  outcome: 'success' | 'failure' | 'guard-rejected';
  fromState: string;
  toState: string;
  commandResults: CommandResult[];
  historyUuid: string;
  rejectedBy?: string; // set when outcome is "guard-rejected"
}
```

`"guard-rejected"` and `rejectedBy` are covered in [Guard-rejected outcome](#guard-rejected-outcome).

Right after locking the instance (step 2), the runtime resolves its governing definition per [Which definition governs](#which-definition-governs): under `versionPolicy: "latest"`, an instance whose current state doesn't exist in the latest definition throws `IncompatibleDefinitionError` instead of proceeding; a pinned instance whose stored snapshot is missing or invalid throws `WorkflowDefinitionError`.

`outcome` is aggregated across both the event execution and the subsequent onEnter chain:

```
outcome = eventResult.outcome === "failure" || onEnterChain.outcome === "failure"
  ? "failure"
  : "success"
```

- A best-effort command returning `ok: false` does **not** taint `outcome`.
- A mandatory command routing to `errorState` surfaces as `outcome: "failure"` even if subsequent onEnter hops succeed.

**Example:**

```ts
const result = await runtime.triggerEvent({
  workflowInstanceUuid: instance.uuid,
  eventName: 'Export',
  subject: orderEntity,
});

console.log(result.outcome); // "success" or "failure"
console.log(result.fromState); // "exportable"
console.log(result.toState); // "exported" or "export_failed"
console.log(result.commandResults.length); // 2
console.log(result.commandResults[0].ok); // true
```

### Storable input

Values the runtime persists must be storable by PostgreSQL, or the write fails -- and in `triggerEvent()` that write happens only after the commands' side effects ran, so the transaction would roll back with no state and no history left behind. The runtime therefore checks caller input at entry and throws `InvalidArgumentError` (400 in NestJS) before any store call:

| Entry point                  | Field                                    | Rejected                                                                                                                                                            |
| ---------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createInstance()`           | `context`, `metadata`, `triggerMetadata` | A NUL (`\u0000`) or an unpaired surrogate (`\uD800`-`\uDFFF`) in any key or string value at any depth, or a value `JSON.stringify` cannot serialize (cycle, BigInt) |
| `triggerEvent()`             | `triggerMetadata`                        | Same as above                                                                                                                                                       |
| `triggerEvent()`             | `eventName`                              | A NUL character (`text` columns reject it; an unpaired surrogate is stored as U+FFFD and is not rejected)                                                           |
| `enqueueEvent()` _(durable)_ | `subject`, `triggerMetadata`             | A NUL or an unpaired surrogate, in addition to the existing plain-JSON rule (see [Durable command progress](durable-execution.md))                                  |

The check runs on the `JSON.stringify` form the stores write, so `Date`s, `toJSON` and dropped members (`undefined`, functions) behave exactly as they do in the database. A valid surrogate pair (an emoji) is accepted. The message names the field (`triggerMetadata must not contain NUL characters or unpaired UTF-16 surrogates`, `eventName must not contain NUL characters`) and never echoes the value. `subject` is not persisted by `triggerEvent()` and is not checked there.

### Guard-rejected outcome

When an event has a `guard` and the guard returns `false`, the runtime returns:

```ts
{
  outcome: "guard-rejected",
  fromState: "<currentState>",
  toState: "<currentState>",   // unchanged
  commandResults: [],
  rejectedBy: "<guard name>",
  historyUuid: "<id of the recorded rejection>",
}
```

A history row is appended (with `outcome = "guard-rejected"` and `rejectedBy` set), but:

- the instance state, version, and context are **not** updated
- `onEnter` chains do **not** run for the unchanged state
- observer `onEnter` events do **not** fire (no transition occurred)

Register guards via the `guardRegistry` option:

```ts
import { InMemoryGuardRegistry, WorkflowRuntime } from '@duraflows/core';

const guardRegistry = new InMemoryGuardRegistry();
guardRegistry.register('submitterIsVerified', {
  name: 'submitterIsVerified',
  evaluate: (subject, ctx) => ctx.context.submitterVerified === true,
});

const runtime = new WorkflowRuntime({
  /* ... */
  guardRegistry,
});
```

### processExpiredWorkflows()

Batch-processes workflow instances whose timeout deadline has passed.

```ts
async processExpiredWorkflows(input?: ProcessExpiredWorkflowsInput): Promise<ProcessExpiredWorkflowsResult>
```

**Parameters:**

| Property | Type     | Default | Description                                |
| -------- | -------- | ------- | ------------------------------------------ |
| `limit`  | `number` | 100     | Maximum instances to process in this batch |

**Behavior:**

1. Opens a short-lived scan transaction that finds up to `limit` instances
   whose timeout is due (expired, not parked, and any scheduled retry
   reached), oldest-due first, via `instanceStore.findExpired(limit, now)`
   (uses `FOR UPDATE SKIP LOCKED` in PostgreSQL). The scan's row locks are
   released when this transaction ends; `now` comes from the injected clock
   rather than the database's `now()`.
2. Processes each expired instance in its **own transaction**:
   - Re-locks the instance with `lockByUuid` and re-checks that its timeout is
     still due — the scan's locks were released, so another worker may have
     processed the instance in between. Instances no longer due are skipped.
   - Resolves the instance's governing definition per [Which definition
     governs](#which-definition-governs) -- each instance is resolved
     independently, inside its own transaction, so a batch mixing pinned
     versions and `"latest"` instances is handled correctly. A resolution
     failure (missing/invalid snapshot, or `IncompatibleDefinitionError`) is
     treated as an infrastructure failure like any other and goes through the
     retry/parking path below, instead of aborting the batch.
   - Resolves the timeout event name from the freshly locked state. If the
     definition changed and no timeout event exists, clears `expiresAt`.
   - Triggers the event with `triggerMetadata: { source: "timeout" }` and runs
     the destination state's on-enter chain.
3. A failure in one instance's transaction rolls back only that instance and does not stop the batch. The failure is then recorded on the instance in a second, small transaction -- but only if, re-locked, the instance is unchanged since the scan (same row `version`, state, `expiresAt` and attempt count) and its timeout is still due; if another worker or a user moved it in between, or it is gone, nothing is recorded. When recorded, the next retry is scheduled with exponential backoff, or, after `timeoutRetry.maxAttempts` consecutive failures, the instance is **parked**. Instances whose timeout keeps failing therefore move behind healthy ones instead of filling every batch. See [Retries and parking](#retries-and-parking).
4. Fires each instance's observers after that instance's transaction commits (not batched at the end of the sweep); a failed instance fires none.

**Returns:**

```ts
interface ProcessExpiredWorkflowsResult {
  processed: number;
  rejected: number;
  businessFailed: Array<{ uuid: string; finalState: string }>;
  failed: Array<{ uuid: string; error: string; attempts?: number; retryAt?: Date | null }>;
  parked: Array<{ uuid: string; error: string }>;
}
```

| Property         | Type                                          | Description                                                                                                                                                                                                                                                |
| ---------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `processed`      | `number`                                      | Instances whose timeout event transitioned — including those that ended on an error path (see `businessFailed`)                                                                                                                                            |
| `rejected`       | `number`                                      | Instances whose timeout event was short-circuited by a guard returning `false`                                                                                                                                                                             |
| `businessFailed` | `Array<{ uuid: string; finalState: string }>` | Subset of `processed` whose event commands or on-enter chain failed and routed to an `errorState`                                                                                                                                                          |
| `failed`         | `Array<{ uuid, error, attempts?, retryAt? }>` | Infrastructure failures: the instance's transaction rolled back. `attempts`/`retryAt` are set only when the failure was recorded (`retryAt: null` when it parked); absent when the instance changed since the scan, was no longer due, or recording failed |
| `parked`         | `Array<{ uuid: string; error: string }>`      | Subset of `failed` parked by this sweep after reaching `timeoutRetry.maxAttempts`                                                                                                                                                                          |

The `error` text in `failed` and `parked` is the same string recorded as `timeoutRetry.lastError`: NUL and unpaired UTF-16 surrogates are replaced with U+FFFD and it is capped at 2,000 UTF-16 code units without splitting a pair. It is derived from the thrown value without ever throwing itself (an `Error`'s `message`, otherwise its string form, falling back to `[object Object]` or `unknown error`), so a hostile thrown value cannot stop the sweep.

**Example:**

```ts
const result = await runtime.processExpiredWorkflows({ limit: 50 });
console.log(`Processed ${result.processed}, guard-rejected ${result.rejected}`);
if (result.businessFailed.length > 0) {
  console.warn(
    `Business errors: ${result.businessFailed.map((f) => `${f.uuid} → ${f.finalState}`).join(', ')}`,
  );
}
if (result.failed.length > 0) {
  console.warn(`Infrastructure failures: ${result.failed.map((f) => f.uuid).join(', ')}`);
}
```

#### Retries and parking

An instance's timeout **fails** when its timeout transaction throws, for example:

- a command throws;
- a command returns `ok: false` with no `errorState` (`CommandFailureError`);
- the workflow definition is missing;
- a database error occurs.

A timeout whose command fails and routes to an `errorState` is a successful transition, not a failure.

After each failure, `instance.timeoutRetry` records the consecutive attempt count, the last error, and either the next `retryAt` or `parkedAt`. With the defaults, the waits between attempts are 1, 2, 4, 8, 16, 32, 60, 60 and 60 minutes, and the 10th consecutive failure parks the instance, about 4 hours after the first failure. A parked instance keeps its state and deadline, and the sweep no longer picks it up.

Any successful transition clears `timeoutRetry`, including a manual `triggerEvent()`. So does `rearmTimeout()`.

**Limits.** `initialDelayMs`, `maxDelayMs` and `maxAttempts` must be positive safe integers and `initialDelayMs` must not exceed `maxDelayMs`. Both delays are also capped at `MAX_TIMEOUT_MS` (exported from `@duraflows/core`): 1e15 ms, about 31,700 years. A larger delay could put `now + delay` past the end of the JavaScript `Date` range, and the resulting Invalid Date `retryAt` would make every attempt to record the failure throw, silently disabling backoff and parking. Out-of-range values throw `InvalidArgumentError` when the runtime is constructed (`timeoutRetry.maxDelayMs must not exceed 1000000000000000 ms (about 31,700 years), got <value>`); the NestJS module's `timeoutRetry` option passes through to the same check.

```ts
// Operators: list parked instances, fix the cause, then re-arm them.
const parked = await runtime.findParkedTimeouts({ workflowName: 'order', limit: 50 });
for (const instance of parked) {
  console.warn(instance.uuid, instance.timeoutRetry?.attempts, instance.timeoutRetry?.lastError);
}
await runtime.rearmTimeout(parked[0].uuid); // the next sweep retries it
```

- `findParkedTimeouts(input?: { limit?: number; workflowName?: string })` returns parked instances oldest-parked first (`limit` defaults to 100).
- `rearmTimeout(uuid)` clears the retry state and returns the instance. It throws `WorkflowInstanceNotFoundError` for an unknown UUID, and leaves an instance without retry state unchanged.

### getAvailableEvents()

Returns the events available for a workflow instance in its current state.

```ts
async getAvailableEvents(input: GetAvailableEventsInput): Promise<AvailableWorkflowEvent[]>
```

**Parameters:**

| Property               | Type     | Required | Description           |
| ---------------------- | -------- | -------- | --------------------- |
| `workflowInstanceUuid` | `string` | Yes      | The instance to query |

**Returns:**

```ts
interface AvailableWorkflowEvent {
  eventName: string;
  targetState?: string;
  errorState?: string;
  hasCommands: boolean;
  hasTimeout: boolean;
  metadata?: Record<string, unknown>;
}
```

Resolves the instance's governing definition per [Which definition governs](#which-definition-governs) and lists that definition's events for the instance's current state -- a pinned instance still on an old version sees that version's events, not the latest. Throws `IncompatibleDefinitionError` under `versionPolicy: "latest"` if the instance's state no longer exists in the latest definition.

**Example:**

```ts
const events = await runtime.getAvailableEvents({
  workflowInstanceUuid: instance.uuid,
});
```

### getInstance()

Returns a workflow instance by UUID, or `null` if not found.

```ts
async getInstance(uuid: string): Promise<WorkflowInstance | null>
```

**Example:**

```ts
const instance = await runtime.getInstance('a1b2c3d4-...');
if (instance) {
  console.log(instance.currentState); // "exportable"
  console.log(instance.context); // { paymentStatus: "paid" }
}
```

### getHistory()

Returns the transition history for a workflow instance.

```ts
async getHistory(
  workflowInstanceUuid: string,
  options?: { limit?: number; offset?: number },
): Promise<WorkflowHistoryRecord[]>
```

**Parameters:**

| Property               | Type     | Required | Description                            |
| ---------------------- | -------- | -------- | -------------------------------------- |
| `workflowInstanceUuid` | `string` | Yes      | The instance to query                  |
| `options.limit`        | `number` | No       | Maximum number of records to return    |
| `options.offset`       | `number` | No       | Number of records to skip (pagination) |

**Example:**

```ts
const history = await runtime.getHistory(instance.uuid, { limit: 50 });
for (const record of history) {
  console.log(
    `${record.fromState} → ${record.toState} via ${record.eventName} at ${record.createdAt}`,
  );
}
```

Each record's `createdAt` is when the store recorded that transition (populated on read; adapters that predate this field return `undefined`). **Caveat:** every history row written inside the same database transaction -- an event plus its entire `onEnter` chain -- shares an identical `createdAt`, so it must not be used to reconstruct the order of steps within a single multi-hop transition, only roughly when the transition happened.

The array returned by `getHistory()` (and `findByInstanceUuid()` underneath it) is itself ordered `created_at DESC, uuid DESC`, so this caveat is also about the order of the returned array, not just the `createdAt` field on each record. With the `@duraflows/pg` default `uuidStrategy` (`gen_random_uuid`), a multi-hop transition's rows come back in an arbitrary (but stable) order; pass `uuidStrategy: "uuidv7"` to `generateMigrationSql()` (PostgreSQL 18+ only) to make them come back in the order they actually happened. See [Persistence: Ordering within a multi-hop transition](./persistence.md#ordering-within-a-multi-hop-transition) for the full explanation and a verified empirical example.

### listDefinitionVersions()

Reports every stored version of a workflow and how many distinct instances still require it — use it to decide when an old version has drained and its commands/guards can be retired. With durable execution enabled, the count includes pending, running, and parked executions captured under that version as well as nonterminal instances stamped with it. An instance counts once per version; it may require its stamped version and a different queued version simultaneously.

```ts
async listDefinitionVersions(workflowName: string): Promise<DefinitionVersionSummary[]>
```

```ts
interface DefinitionVersionSummary {
  version: number;
  contentHash: string;
  registeredAt: Date;
  activeInstances: number; // distinct instances requiring this version, including active queued snapshots
}
```

Results are ordered by `version` ascending (`WorkflowDefinitionStore.listVersions()`'s contract). "Terminal" means a state with no `events` (or an empty map), whether or not it has an `onEnter`: an `onEnter` runs only inside the transition that enters the state, so an instance resting there never executes that version again — the same rule the [startup executability check](#startup-executability-check) uses; instances resting in one are not counted as active.

Terminal-state exclusions apply only to stamped instances; an active queued snapshot still retains its captured version. Completed and cancelled executions contribute no queued dependency. Stop producers from accepting work under a version before retiring its handlers: these counts describe a point in time.

A plain read: it does not call `initialize()`, so it can be used before or independently of runtime startup.

**Throws:**

- `WorkflowError("listDefinitionVersions requires a definition store")` — the runtime was constructed without a `definitionStore`.
- `WorkflowError` — durable execution is enabled but the custom execution store does not implement `countInstancesUsingDefinition`. Inspection requires this capability to include queued snapshots safely.

**Example:**

```ts
const versions = await runtime.listDefinitionVersions('order');
// [{ version: 1, contentHash: "...", registeredAt: ..., activeInstances: 0 }, ...]
const drained = versions.filter((v) => v.version < 2 && v.activeInstances === 0);
```

### migrateInstances()

_(v7.1.0)_ Moves chosen instances of a workflow from one stored definition version to another: pure relabeling, with an optional state mapping and context transform. See [Migrating instances](./workflow-definitions.md#migrating-instances) for when to reach for it and what it deliberately doesn't do.

```ts
async migrateInstances(input: MigrateInstancesInput): Promise<MigrateInstancesResult>
```

**(v7.2.0) Three behavior changes reach every caller**, even one that passes none of `states`/`excludeStates`/`cursor` below: (1) a `transformContext` that returns an object whose prototype isn't a plain object prototype (a `Date`, `Map`, class instance), or one whose `toJSON` turns it into a non-object, now fails that instance with `transformContext must return a plain object` instead of storing whatever came back -- non-objects and arrays were already rejected in 7.1, and plain objects from another realm (such as Jest's vm contexts) are accepted; (2) a `findInstanceUuids` page that isn't strictly ascending past the cursor, or that contains an entry that isn't a non-empty string, now throws `MigrationInterruptedError` instead of continuing on bad data, and a page longer than requested is silently truncated to it; (3) a `findInstanceUuids` rejection while listing candidates now arrives wrapped as `MigrationInterruptedError`, with the original error as `cause`, instead of escaping unwrapped -- so an `instanceof <YourStoreError>` check must test `error.cause`, not `error`. See [`MigrationInterruptedError`](#migrationinterruptederror) below. `MigrateInstancesResult` also gains two required fields, `nextCursor` and `warnings`: hand-built results, mocks and exact `toEqual` assertions on a result need both.

**MigrateInstancesInput:**

| Property           | Type                                                                         | Required | Description                                                                                                                                                                |
| ------------------ | ---------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflowName`     | `string`                                                                     | Yes      | The workflow to migrate instances of.                                                                                                                                      |
| `fromVersion`      | `number`                                                                     | Yes      | The stored version candidates must currently be stamped with. Does not need to be in the definition store.                                                                 |
| `toVersion`        | `number`                                                                     | Yes      | The target version. Must be in the definition store (or be the in-code version) and structurally valid.                                                                    |
| `stateMapping`     | `Record<string, string>`                                                     | No       | Current state → target state, for renamed or removed states only. Every value must be an own state of `toVersion` with no `onEnter`.                                       |
| `transformContext` | `(context, instance: Readonly<WorkflowInstance>) => Record<string, unknown>` | No       | Pure. Called with a deep clone of the context and a deep-frozen clone of the instance; must return a plain object _(v7.2.0)_; its result is stored as its JSON round trip. |
| `instanceUuids`    | `readonly string[]`                                                          | No       | Scope-down; de-duplicated, order kept. Omit to migrate every instance on `fromVersion` (requires `findInstanceUuids`). Not with `cursor`.                                  |
| `limit`            | `number`                                                                     | No       | Caps how many candidates this call _examines_ (migrated, skipped and failed all count). Default: no cap.                                                                   |
| `dryRun`           | `boolean`                                                                    | No       | Validate and report; write nothing, fire no observers.                                                                                                                     |
| `states`           | `readonly string[]`                                                          | No       | _(v7.2.0)_ Only instances whose current state is one of these. Must not be empty.                                                                                          |
| `excludeStates`    | `readonly string[]`                                                          | No       | _(v7.2.0)_ Never instances whose current state is one of these. May be empty (excludes nothing).                                                                           |
| `cursor`           | `string`                                                                     | No       | _(v7.2.0)_ Resume paging strictly after this UUID -- a previous result's `nextCursor`. Not with `instanceUuids`.                                                           |

**MigrateInstancesResult:**

| Property     | Type                                  | Description                                                                                                                                                                                                                      |
| ------------ | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dryRun`     | `boolean`                             | Echoes `input.dryRun` (`false` when omitted).                                                                                                                                                                                    |
| `migrated`   | `Array<{ uuid; fromState; toState }>` | Migrated instances (or, in a dry run, instances that would migrate).                                                                                                                                                             |
| `skipped`    | `Array<{ uuid; reason }>`             | Instances left untouched on `fromVersion`, with a reason -- see below.                                                                                                                                                           |
| `failed`     | `Array<{ uuid; error }>`              | Instances whose own transaction rolled back; the batch continues.                                                                                                                                                                |
| `nextCursor` | `string \| null`                      | _(v7.2.0)_ Last UUID examined, to pass as the next call's `cursor`. `null` when every candidate was examined, or `instanceUuids` was given. Also set this way when `MigrationInterruptedError` interrupts the call -- see below. |
| `warnings`   | `string[]`                            | _(v7.2.0)_ Non-fatal problems, such as `toVersion` referencing unregistered commands/guards -- exact format below.                                                                                                               |

**Upfront validation.** Every one of these runs before any instance row is touched, in the order listed; the first failure throws and nothing is written:

| Check                                                                                                       | Error                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A definition store is configured                                                                            | `WorkflowError("migrateInstances requires a definition store")`                                                                                                                                                                                                                                     |
| The definition sync (the first step of `initialize()`) succeeds -- it runs before the argument checks below | `WorkflowDefinitionError` for a registered definition whose content changed without a version bump, or whatever the definition store throws                                                                                                                                                         |
| `fromVersion` and `toVersion` are positive safe integers                                                    | `InvalidArgumentError("fromVersion must be a positive integer, got <value>")` (and likewise for `toVersion`)                                                                                                                                                                                        |
| `fromVersion !== toVersion` (downgrades are allowed)                                                        | `InvalidArgumentError("fromVersion and toVersion must differ")`                                                                                                                                                                                                                                     |
| `limit`, when given, is a positive safe integer                                                             | `InvalidArgumentError("limit must be a positive integer, got <value>")`                                                                                                                                                                                                                             |
| `states`, when given, is a non-empty array of strings _(v7.2.0)_                                            | `InvalidArgumentError("states must not be empty")` (empty array) or `InvalidArgumentError("states must contain only strings")` (not an array, or a non-string entry)                                                                                                                                |
| `excludeStates`, when given, is an array of strings _(v7.2.0)_                                              | `InvalidArgumentError("excludeStates must contain only strings")`                                                                                                                                                                                                                                   |
| `cursor`, when given, is a non-empty string, and not combined with `instanceUuids` _(v7.2.0)_               | `InvalidArgumentError("cursor must be a non-empty string")`, or `InvalidArgumentError("cursor cannot be combined with instanceUuids")`                                                                                                                                                              |
| `workflowName` is registered                                                                                | `WorkflowDefinitionError` (`Workflow "<name>": Workflow not found in registry`)                                                                                                                                                                                                                     |
| `toVersion` is in the store and structurally valid                                                          | `WorkflowDefinitionError`, raised while loading the target version the same way a pinned instance's snapshot is loaded -- missing: `Workflow "<name>": version <toVersion> is not in the definition store`; invalid: `Workflow "<name>": stored version <toVersion> is invalid: <validator errors>` |
| Every `stateMapping` value is an own state of `toVersion`                                                   | `InvalidArgumentError('stateMapping maps "<from>" to "<to>", which is not a state of version <toVersion>')`                                                                                                                                                                                         |
| No `stateMapping` value is a target state with an `onEnter`                                                 | `InvalidArgumentError('stateMapping maps "<from>" to "<to>", which has an onEnter in version <toVersion>; migration never runs onEnter')`                                                                                                                                                           |
| `instanceUuids` given, or the instance store implements `findInstanceUuids`                                 | `WorkflowError("migrateInstances without instanceUuids requires an instance store that implements findInstanceUuids")`                                                                                                                                                                              |

`stateMapping` keys are looked up as own properties only (`Object.hasOwn`), so a state literally named `"toString"` is never matched through the prototype chain.

**Per-instance behavior**, once validation passes. Each candidate runs in its own transaction through the same observer-delivery path as `triggerEvent()`:

1. Lock the row (`lockByUuid`) and re-check it — this also catches an instance another worker migrated or re-stamped after it was listed.
2. _(v7.2.0)_ Check `states`/`excludeStates`, if given, against the current state; a non-matching instance is skipped (`state <s> is excluded by the state filter`).
3. Resolve the target state: the `stateMapping` entry for the current state, or the same-named state in `toVersion` when one exists, or skip.
4. Run `transformContext`, if given; its return value must be a plain object -- its prototype is `null` or any realm's `Object.prototype` (a prototype whose own prototype is `null`), so plain objects from another realm pass -- and still one after its JSON round trip. A `Date`, `Map`, array or class instance, or an object whose `toJSON` returns a non-object, fails the instance with `transformContext must return a plain object` _(v7.2.0)_.
5. Relabel: `currentState` and `definitionVersion` move to the target; `expiresAt` is recomputed from `lastTransitionAt` (elapsed time is preserved, so a deadline already in the past fires on the next sweep); `timeoutRetry` is cleared; `version` and `updatedAt` bump. `lastTransitionAt` is **unchanged** — migration is not a transition.
6. Append a `$migrated` history row (`outcome: "success"`, `commandResultsJson: []`, `triggerMetadata: { source: "migration", fromVersion, toVersion }`) and queue an observer event with `triggerEvent: "$migrated"` and a fresh `transitionUuid`, fired after commit — even when the state name didn't change.

A throw anywhere in this per-instance sequence -- locking the row, resolving the target state, running `transformContext`, updating the instance, or appending the history row -- rolls back that instance's transaction only and records it in `failed` (for example an invalid or throwing `transformContext`, an optimistic-lock conflict, or a database error); the batch continues with the next candidate. Each migrated instance also ensures the target version's snapshot in its transaction; if the stored snapshot's content differs from the copy the call planned with (a stale cached copy), the candidate fails with `stored version <v> differs from the copy loaded earlier ...` and the cached copy is dropped. The target is loaded once per call, so every later candidate in the same call fails with the same message; the next call -- or the batch loop's post-loop retry of `failed` by `instanceUuids` -- re-reads and uses the stored version. This is distinct from a failure _listing_ candidates in the first place, which stops the whole call -- see [`MigrationInterruptedError`](#migrationinterruptederror) below.

**Skip reasons** (`result.skipped[].reason`, verbatim):

| Reason                                                               | When                                                                                                                         |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `not found`                                                          | `findByUuid`/`lockByUuid` returned nothing for that UUID                                                                     |
| `belongs to workflow <name>`                                         | The UUID exists but belongs to a different workflow                                                                          |
| `unstamped`                                                          | `definitionVersion` is `null` (a pre-5.0 instance)                                                                           |
| `on version <v>, not <fromVersion>`                                  | Already migrated, or re-stamped, since it was listed -- or an explicit `instanceUuids` entry that was never on `fromVersion` |
| `state <s> is excluded by the state filter` _(v7.2.0)_               | Current state doesn't pass `states`/`excludeStates`                                                                          |
| `state <s> has no mapping and does not exist in version <toVersion>` | No `stateMapping` entry for the current state, and no same-named state in `toVersion`                                        |
| `state <s> has an onEnter in version <toVersion>`                    | Keeps its current name, but that state now has an `onEnter` in `toVersion`                                                   |

**Candidates and paging.** With `instanceUuids`, candidates are exactly those UUIDs, de-duplicated and in order; `states`/`excludeStates` still apply per candidate (step 2 above), and a filtered-out explicit UUID counts against `limit` like any other candidate. Without `instanceUuids`, candidates come from `instanceStore.findInstanceUuids`, called with `states`/`excludeStates` passed through as hints (see [`WorkflowInstanceStore.findInstanceUuids`](./persistence.md#workflowinstancestore) -- honoring them is optional) and `afterUuid` set to `cursor` on the first page, then to the previous page's last UUID; a store that honors the hints never returns an excluded instance, so it's never examined and never counted against `limit`; a store that ignores them still gets filtered correctly via step 2, just less efficiently. Pages are capped at 100 (or `limit` minus what's already been examined, if smaller) and truncated to that size even if the store returns more _(v7.2.0)_; each page must be strictly ascending past the previous page's last UUID and contain only non-empty strings, or the call is interrupted -- see [`MigrationInterruptedError`](#migrationinterruptederror) below. Paging stops when a page comes back empty or `limit` candidates have been examined.

Within one call, that cursor means a candidate is never revisited. Passing `cursor` carries that guarantee across calls too: `nextCursor` from one call becomes the next call's `cursor`, so a skipped or failed instance is never re-examined just because it didn't migrate -- nor retried: collect `failed` across the loop and retry it by `instanceUuids`. A pass also never sees an instance created on `fromVersion` behind the cursor, or one that moves into the state filter after the cursor passed it, so confirm with `listDefinitionVersions()`. Without `cursor`, each call still resets to the lowest UUID -- the 7.1 behavior, now scoped to cursor-less calls: a migrated instance has left `fromVersion` for good and won't reappear, but a skipped or failed instance stays on `fromVersion` and is examined again — and counted against `limit` again — by the next call with the same input. With `limit` set and no `cursor`, enough unmigratable instances sorting first can make a call report `migrated: []` while migratable ones still wait further along in UUID order. See [Migrating instances](./workflow-definitions.md#migrating-instances) for the batch loop.

**`nextCursor` and `warnings`.** `nextCursor` is the last UUID examined when the call stopped at `limit` while paging; `null` when every candidate was examined or `instanceUuids` was given. `warnings` reports non-fatal problems with `toVersion`; today the only case is a target referencing a command or guard this process hasn't registered: `version <toVersion> references unregistered commands [<name>, ...], guards [<name>, ...]` (either list omitted when empty) -- migration still runs, since it never calls commands or guards.

### MigrationInterruptedError

_(v7.2.0)_ Thrown instead of returning when _listing_ candidates fails: the store's `findInstanceUuids` rejected, or the page-shape checks above failed (`findInstanceUuids returned a page that does not advance past <uuid|"the start">` or `findInstanceUuids returned a page with an entry that is not a UUID string`, both `WorkflowError`). It is never thrown for a per-instance problem -- those land in `result.failed` and the batch continues (see above). `error.result` is the same `MigrateInstancesResult` the call would otherwise have returned, complete up to the interruption; `error.result.nextCursor` is the last UUID examined, or the input `cursor` (`null` without one) if none was examined yet. `error.cause` is the original error -- the store's rejection, or the `WorkflowError` from a bad page -- so an `instanceof <YourStoreError>` check must test `error.cause`, not `error` itself. To resume, keep `error.result`'s `skipped` and `failed` (a resumed call won't examine them again) and call again with `cursor: error.result.nextCursor ?? undefined`, capping consecutive retries -- the batch loop in [Migrating instances](./workflow-definitions.md#migrating-instances) does exactly that, and retries `failed` by UUID afterwards.

**Dry run.** Each candidate is read with `findByUuid` (no lock, no transaction); steps 1–4 above still run, including `transformContext`. Nothing is written and no observers fire; the result reports what would happen.

**Throws:** the upfront validation errors above, and `MigrationInterruptedError` (above) when listing candidates fails partway through; see also `initialize()`'s [split](#initialize) — `migrateInstances` awaits only the definition sync, not the startup executability check, since fixing that check is often the point of migrating.

**Example:** see [Migrating instances](./workflow-definitions.md#migrating-instances).

### getHandle()

Returns a `WorkflowHandle` -- a thin proxy that binds the instance UUID and delegates all operations to the runtime. The handle caches nothing; every method is a fresh call.

```ts
getHandle(uuid: string): WorkflowHandle
```

This method is **synchronous** -- it does not hit the database. It simply creates a `WorkflowHandle` that holds the UUID and a reference to the runtime.

**Example:**

```ts
const handle = runtime.getHandle(instance.uuid);
// Now use the handle instead of passing the UUID everywhere
```

See [WorkflowHandle](#workflowhandle) below for the full API.

## WorkflowHandle

A lightweight proxy that binds a workflow instance UUID and delegates all operations to the runtime. Inspired by Temporal's workflow handle pattern.

The handle is the recommended way to interact with an existing workflow instance. It eliminates UUID repetition and provides a discoverable API.

```ts
import { WorkflowHandle } from '@duraflows/core';
```

**Key properties:**

- **No cached state** -- every method call hits the persistence layer
- **Synchronous creation** -- `getHandle()` does not query the database
- **Safe to pass around** -- the handle is just a UUID + a runtime reference

### API

| Method                              | Returns                             | Description                           |
| ----------------------------------- | ----------------------------------- | ------------------------------------- |
| `getInstance()`                     | `Promise<WorkflowInstance \| null>` | Get the current instance data         |
| `triggerEvent(eventName, options?)` | `Promise<WorkflowExecutionResult>`  | Trigger an event on the instance      |
| `getAvailableEvents()`              | `Promise<AvailableWorkflowEvent[]>` | Get events available in current state |
| `getHistory(options?)`              | `Promise<WorkflowHistoryRecord[]>`  | Get transition history                |

**`triggerEvent` options:**

| Property          | Type                      | Required | Description                          |
| ----------------- | ------------------------- | -------- | ------------------------------------ |
| `subject`         | `unknown`                 | No       | Domain entity passed to commands     |
| `triggerMetadata` | `Record<string, unknown>` | No       | Metadata about who/what triggered it |

### Example

```ts
// Create an instance, then get a handle
const instance = await runtime.createInstance({
  workflowName: 'order',
  metadata: { orderId: 'ORD-123' },
});
const handle = runtime.getHandle(instance.uuid);

// Read current state
const current = await handle.getInstance();
console.log(current?.currentState); // "new"

// Check what events are available
const events = await handle.getAvailableEvents();
console.log(events.map((e) => e.eventName)); // ["PaymentReceived", "Cancel"]

// Trigger an event
const result = await handle.triggerEvent('PaymentReceived', {
  subject: orderEntity,
  triggerMetadata: { source: 'webhook' },
});
console.log(result.toState); // "exportable"

// View history
const history = await handle.getHistory({ limit: 10 });
```

## WorkflowValidator

Validates a workflow definition for structural correctness.

```ts
import { WorkflowValidator } from '@duraflows/core';

const validator = new WorkflowValidator();
const result = validator.validate(definition);

if (!result.valid) {
  for (const error of result.errors) {
    console.error(`${error.path}: ${error.message}`);
  }
}
```

### validate()

```ts
validate(definition: WorkflowDefinition, options?: WorkflowValidationOptions): ValidationResult
```

**WorkflowValidationOptions:**

| Property            | Type          | Description                                                                         |
| ------------------- | ------------- | ----------------------------------------------------------------------------------- |
| `knownCommandNames` | `Set<string>` | If provided, validates that all command name references in events exist in this set |

**Returns:**

```ts
interface ValidationResult {
  valid: boolean;
  errors: ValidationError[];
}

interface ValidationError {
  path: string; // e.g. "states.new.events.Export.targetState"
  message: string; // e.g. 'Target state "unknown" does not exist in states'
}
```

## WorkflowCompiler

Compiles a `WorkflowDefinition` into a finita `Process` with `CallbackCondition` guards.

```ts
import { WorkflowCompiler } from '@duraflows/core';

const compiler = new WorkflowCompiler();
const compiled = compiler.compile(definition);
// compiled.process is a finita ProcessInterface
// compiled.definition is the original definition
```

### compile()

```ts
compile(definition: WorkflowDefinition): CompiledWorkflow
```

**Compilation strategy:**

- Creates a finita `State` for each workflow state
- For each event with a `targetState`: creates a success transition guarded by `context.get("workflow:eventOutcome") === "success"`
- For each event with an `errorState`: creates a failure transition guarded by `context.get("workflow:eventOutcome") === "failure"`
- Caches compiled processes by definition name. Uses a JSON hash of the definition to detect changes — if the same name is recompiled with a different definition, the cache is invalidated and a fresh compilation is performed

**Returns:**

```ts
interface CompiledWorkflow {
  definition: WorkflowDefinition;
  process: ProcessInterface; // finita Process
}
```

## CommandExecutor

Executes commands sequentially with a fail-fast policy.

```ts
import { CommandExecutor } from '@duraflows/core';

const executor = new CommandExecutor(commandRegistry);
const result = await executor.execute(commands, subject, context);
```

### Constructor

```ts
new CommandExecutor(commandRegistry: WorkflowCommandRegistry)
```

### execute()

```ts
async execute(
  commands: WorkflowCommandRef[],
  subject: unknown,
  context: WorkflowExecutionContext,
): Promise<CommandExecutionResult>
```

**Behavior:**

1. If `commands` is empty, returns `{ outcome: "success", commandResults: [] }`
2. For each command in order:
   - Resolves the handler from `commandRegistry.get(name)`
   - Calls `command.execute(subject, context)`
   - If the command throws and `command.bestEffort === true`, catches the exception and records `{ ok: false, code: "BEST_EFFORT_THROWN", ... }` — chain continues
   - If `result.ok === false` and `command.bestEffort === true`, records the result and continues — chain is not stopped
   - If `result.ok === false` and the command is not best-effort, stops immediately (remaining commands are skipped)
   - If the command throws and is not best-effort, the exception propagates (not caught)

**Returns:**

```ts
interface CommandExecutionResult {
  outcome: 'success' | 'failure';
  commandResults: CommandResult[];
}
```

## OnEnterExecutor

Processes onEnter auto-transition chains. Given a starting state, it checks for `onEnter` definitions and follows the chain until reaching a state without `onEnter` (or hitting the depth limit).

```ts
import { OnEnterExecutor } from '@duraflows/core';

const executor = new OnEnterExecutor(commandExecutor);
const result = await executor.executeChain(
  definition,
  startingState,
  instanceUuid,
  subject,
  context,
  maxDepth,
);
```

### Constructor

```ts
new OnEnterExecutor(commandExecutor: CommandExecutor)
```

### executeChain()

```ts
async executeChain(
  definition: WorkflowDefinition,
  startingState: string,
  instanceUuid: string,
  subject: unknown,
  context: WorkflowExecutionContext,
  maxDepth: number,
): Promise<OnEnterChainResult>
```

**Behavior:**

1. Checks if the current state has an `onEnter` definition -- if not, returns immediately
2. Executes commands via `CommandExecutor` (fail-fast, same pattern as events)
3. On success + `targetState`: records hop, transitions. On failure + `errorState`: records hop, transitions. On failure + no `errorState`: throws `CommandFailureError`. On success + no `targetState`: records hop (commands ran as side effects), stops.
4. Increments depth counter, throws `OnEnterDepthExceededError` if exceeded
5. Repeats from step 1 with the new state

The `context` object is shared by reference -- command mutations accumulate across hops.

**Returns:**

```ts
interface OnEnterChainResult {
  finalState: string;
  outcome: 'success' | 'failure'; // "failure" if ANY hop routed to errorState, else "success"
  hops: OnEnterHopResult[];
}

interface OnEnterHopResult {
  fromState: string;
  toState: string;
  transitionUuid: string;
  outcome: 'success' | 'failure';
  commandResults: CommandResult[];
}
```

`OnEnterChainResult.outcome` is `"failure"` if any hop routed to `errorState`, otherwise `"success"`. Prefer inspecting `outcome` directly rather than examining the last hop or last command result.

## EventExecutor

Orchestrates the full event lifecycle: validation, command execution, and finita state transition.

```ts
import { EventExecutor } from '@duraflows/core';

const eventExecutor = new EventExecutor(commandExecutor);
const result = await eventExecutor.execute(
  compiled,
  currentState,
  eventName,
  instanceUuid,
  subject,
  context,
);
```

### Constructor

```ts
new EventExecutor(commandExecutor: CommandExecutor)
```

### execute()

```ts
async execute(
  compiledWorkflow: CompiledWorkflow,
  currentState: string,
  eventName: string,
  instanceUuid: string,
  subject: unknown,
  context: WorkflowExecutionContext,
): Promise<EventExecutionResult>
```

**Behavior:**

1. Validates the event exists on the current state
2. Executes commands via `CommandExecutor`
3. If failure and no `errorState`, throws `CommandFailureError`
4. Sets `workflow:eventOutcome` on finita context
5. Creates a finita `Statemachine` from the compiled process at the current state
6. Calls `statemachine.triggerEvent()`
7. Returns the resulting state

**Returns:**

```ts
interface EventExecutionResult {
  outcome: 'success' | 'failure';
  fromState: string;
  toState: string;
  commandResults: CommandResult[];
}
```

## TimeoutResolver

Computes timeout deadlines and finds timeout event names.

```ts
import { TimeoutResolver } from '@duraflows/core';

const resolver = new TimeoutResolver();
```

### computeDeadline()

```ts
computeDeadline(definition: WorkflowDefinition, stateName: string, now: Date): Date | null
```

Returns the deadline `Date` for the timeout event on the given state, or `null` if no timeout event exists.

**Duration calculation:** Sums all defined fields:

```
totalMs = (afterMinutes * 60000) + (afterHours * 3600000) + (afterDays * 86400000)
deadline = new Date(now.getTime() + totalMs)
```

### getTimeoutEventName()

```ts
getTimeoutEventName(definition: WorkflowDefinition, stateName: string): string | null
```

Returns the name of the event that has a `timeout` definition on the given state, or `null`.

## toMermaidDiagram

Generates a [Mermaid](https://mermaid.js.org/) flowchart diagram from a workflow definition. The output visualizes states, events, error paths, timeouts, onEnter auto-transitions, and optionally command names.

```ts
import { toMermaidDiagram } from '@duraflows/core';
```

### Signature

```ts
function toMermaidDiagram(definition: WorkflowDefinition, options?: MermaidDiagramOptions): string;
```

### MermaidDiagramOptions

| Option         | Type           | Default | Description                                 |
| -------------- | -------------- | ------- | ------------------------------------------- |
| `showCommands` | `boolean`      | `false` | Show command names on event nodes           |
| `direction`    | `"TB" \| "LR"` | `"TB"`  | Diagram direction: top-bottom or left-right |

### Visual encoding

- **States** are rendered as rectangles with bold text and a light grey background
- **Events** are rendered as stadium (rounded) nodes between the source state and target state
- **Success paths** (event → targetState) use green arrows
- **Error paths** (event → errorState) use red dashed arrows
- **Timeouts** show a hourglass emoji with the duration (e.g., `⧖14d`)
- **onEnter** auto-transitions are rendered as `🗲` nodes
- **Terminal states** (no outbound events or onEnter targets) connect to an end node

### Examples

```ts
// Default — clean overview
const diagram = toMermaidDiagram(orderWorkflow);

// Show command names
const detailed = toMermaidDiagram(orderWorkflow, { showCommands: true });

// Left-to-right layout
const horizontal = toMermaidDiagram(orderWorkflow, { direction: 'LR' });
```

The returned string is valid Mermaid `flowchart` syntax. Paste it into any Mermaid-compatible renderer (GitHub markdown, mermaid.live, Docusaurus, etc.).

Node ids are derived from state names. A state whose name is a Mermaid flowchart keyword (`end`, `class`, `style`, `click`, `graph`, `subgraph` and so on) gets a suffixed id such as `end_2`, or the next free suffix if another node already has that id, so the diagram still parses. Its visible label stays the real state name.

## WorkflowCommand Interface

Command handlers implement this interface:

```ts
interface WorkflowCommand<TSubject = unknown> {
  readonly bestEffort?: boolean;
  execute(
    subject: TSubject,
    context: WorkflowExecutionContext,
  ): Promise<CommandResult> | CommandResult;
}
```

### bestEffort

When `bestEffort` is `true` the command is treated as a fire-and-forget side effect. Failure semantics differ from mandatory commands:

- If the command returns `{ ok: false, ... }`, the result is recorded but the chain continues as if the command had succeeded.
- If the command throws, the runtime catches the exception and converts it to a `CommandResult`:
  ```ts
  { ok: false, code: "BEST_EFFORT_THROWN", message, error: { name, message, stack? } }
  ```
  The chain continues. The `error` field is a serializable shape (not the raw thrown value) — safe to persist via `JSON.stringify`.
- A best-effort `ok: false` result does **not** taint `outcome` — `outcome` remains `"success"` unless a mandatory command fails.

Non-best-effort commands retain the current behavior: `ok: false` stops the chain (or routes to `errorState`); throws propagate.

**Example:**

```ts
class EmitMetricsCommand implements WorkflowCommand {
  readonly bestEffort = true;

  async execute(subject: unknown, ctx: WorkflowExecutionContext): Promise<CommandResult> {
    try {
      await metrics.increment('transition', { to: ctx.toState });
      return { ok: true };
    } catch (error) {
      return { ok: false, code: 'METRICS_DOWN', error };
    }
  }
}
```

### CommandResult

```ts
interface CommandResult {
  ok: boolean;
  code?: string;
  message?: string;
  metadata?: Record<string, unknown>;
  error?: unknown;
}
```

| Property   | Type                      | Description                                                                      |
| ---------- | ------------------------- | -------------------------------------------------------------------------------- |
| `ok`       | `boolean`                 | `true` if the command succeeded, `false` if it failed                            |
| `code`     | `string`                  | Machine-readable result code (e.g., `"PAYMENT_CHARGED"`, `"INSUFFICIENT_FUNDS"`) |
| `message`  | `string`                  | Human-readable description                                                       |
| `metadata` | `Record<string, unknown>` | Additional command-specific data                                                 |
| `error`    | `unknown`                 | Error details (for failures)                                                     |

### WorkflowExecutionContext

Passed to every command during execution. Provides access to the workflow's mutable context and immutable metadata.

```ts
interface WorkflowExecutionContext {
  triggerMetadata: Readonly<Record<string, unknown>>;
  now: Date;
  context: Record<string, unknown>;
  metadata: Readonly<Record<string, unknown>>;
  readonly commandMetadata: Readonly<Record<string, unknown>>;
  readonly fromState: string | null;
  readonly toState: string;
  readonly transitionUuid: string;
  readonly workflowInstanceUuid?: string;
  readonly workflowName?: string;
  readonly definitionVersion?: number;
  readonly eventName?: string;
  readonly timeout?: { readonly idempotencyKey: string; readonly attempt: number };
}
```

| Property                                                    | Type                                          | Description                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `triggerMetadata`                                           | `Readonly<Record<string, unknown>>`           | Optional metadata about who/what triggered the event (frozen object)                                                                                                                                                                                                                        |
| `now`                                                       | `Date`                                        | Current timestamp from the injected clock                                                                                                                                                                                                                                                   |
| `context`                                                   | `Record<string, unknown>`                     | **Mutable.** The workflow's working memory. Commands can change its properties or assign a new plain object to `ctx.context`, which replaces it. Changes are persisted after the transition.                                                                                                |
| `metadata`                                                  | `Readonly<Record<string, unknown>>`           | **Read-only.** The workflow's immutable identity labels set at creation. Attempting to write will be ignored (frozen object).                                                                                                                                                               |
| `commandMetadata`                                           | `Readonly<Record<string, unknown>>`           | **Read-only.** A deep-cloned, deep-frozen copy of the `metadata` field from the `WorkflowCommandRef` that invoked this command. `{}` when the ref defines no metadata. Each command in a chain sees its own metadata, not a prior command's.                                                |
| `fromState`                                                 | `string \| null`                              | The state the workflow is leaving. `null` when entering the initial state on create.                                                                                                                                                                                                        |
| `toState`                                                   | `string`                                      | The state being entered for this command's execution. May differ from the eventual final state in an onEnter chain.                                                                                                                                                                         |
| `transitionUuid`                                            | `string`                                      | UUID identifying this state entry. All commands running on entry to a given state (event commands + onEnter commands for that hop) share the same UUID. A fresh UUID is generated when the chain transitions to a new state. The matching observer `StateEnterEvent` carries the same UUID. |
| `workflowInstanceUuid`, `workflowName`, `definitionVersion` | `string`, `string`, `number`                  | The instance the command or guard runs for, and the definition version that governs the transition. Always set by the runtime; optional in the type so that contexts built by hand in tests keep compiling.                                                                                 |
| `eventName`                                                 | `string`                                      | The event being processed, or `"onEnter"` for a state's `onEnter` commands. Always set by the runtime, like the fields above.                                                                                                                                                               |
| `timeout`                                                   | `{ idempotencyKey: string; attempt: number }` | Present only while `processExpiredWorkflows()` handles a timeout. `idempotencyKey` is the same on every attempt at this deadline and different for each command, so pass it to external systems: `transitionUuid` changes with every attempt. `attempt` starts at 1.                        |

A command's result, and the context it leaves behind, must be JSON that PostgreSQL can store (no `BigInt`, NUL character or unpaired surrogate). The runtime checks both right after the command and throws a `WorkflowError` that names it; for a best-effort command, an unstorable result is recorded as a failure instead.

See [Context and Metadata](./workflow-definitions.md#context-and-metadata) for a full explanation of the difference.

### Example Command

```ts
class ChargePaymentCommand implements WorkflowCommand<Order> {
  constructor(private readonly paymentGateway: PaymentGateway) {}

  async execute(subject: Order, ctx: WorkflowExecutionContext): Promise<CommandResult> {
    // Read immutable metadata
    const customerId = ctx.metadata.customerId as string;

    try {
      const charge = await this.paymentGateway.charge({
        amount: subject.total,
        currency: subject.currency,
        customerId,
      });

      // Write to mutable context — persisted after transition
      ctx.context.chargeId = charge.id;
      ctx.context.chargedAt = ctx.now.toISOString();

      return {
        ok: true,
        code: 'CHARGED',
        metadata: { chargeId: charge.id },
      };
    } catch (err) {
      // Track retry count in context
      const retryCount = (ctx.context.paymentRetries as number) ?? 0;
      ctx.context.paymentRetries = retryCount + 1;

      // CommandResult is stored in history and the optional NestJS REST controllers
      // return it verbatim: log the raw error server-side and return a fixed code
      // and a non-sensitive message instead of err.message or the error object.
      console.error('chargePayment failed', { customerId, err });
      return {
        ok: false,
        code: 'PAYMENT_FAILED',
        message: 'Payment charge failed',
      };
    }
  }
}
```

## Registries

### WorkflowDefinitionRegistry

The shared interface exposes read-only access. Registration is on the concrete class only.

```ts
interface WorkflowDefinitionRegistry {
  get(workflowName: string): WorkflowDefinition;
  has(workflowName: string): boolean;
  getAll(): WorkflowDefinition[];
}
```

**InMemoryDefinitionRegistry** is the built-in implementation. It accepts an optional `WorkflowValidator` and `WorkflowCompiler` as constructor dependencies. When provided, `register()` validates and pre-compiles the definition eagerly -- so invalid definitions fail at startup, not at runtime. You can also pass `validationOptions` (e.g., `knownCommandNames`) to enable command name cross-validation.

```ts
import { InMemoryDefinitionRegistry, WorkflowValidator, WorkflowCompiler } from '@duraflows/core';

const registry = new InMemoryDefinitionRegistry({
  validator: new WorkflowValidator(),
  compiler: new WorkflowCompiler(),
  // Optional: cross-validate command references against known names
  // validationOptions: { knownCommandNames: new Set(["chargePayment", "sendEmail"]) },
});

// register() is on the concrete class, not the interface
registry.register(orderWorkflow); // validates + compiles immediately
registry.register(ticketWorkflow);

const def = registry.get('order'); // returns the definition
registry.has('order'); // true
registry.getAll(); // [orderWorkflow, ticketWorkflow]
```

Throws `WorkflowDefinitionError` on duplicate registration, validation failure, or unknown lookup.

### WorkflowCommandRegistry

The shared interface exposes read-only access. Registration is on the concrete class only.

```ts
interface WorkflowCommandRegistry {
  get(name: string): WorkflowCommand;
  has(name: string): boolean;
}
```

**InMemoryCommandRegistry** is the built-in implementation. Throws `WorkflowError` on duplicate registration or unknown lookup.

```ts
import { InMemoryCommandRegistry } from '@duraflows/core';

const registry = new InMemoryCommandRegistry();
// register() is on the concrete class, not the interface
registry.register('chargePayment', new ChargePaymentCommand(gateway));
registry.register('sendEmail', new SendEmailCommand(mailer));

const cmd = registry.get('chargePayment'); // returns the command instance
```

## WorkflowClock

```ts
interface WorkflowClock {
  now(): Date;
}
```

The clock is used for all timestamps (creation, transitions, timeout deadlines). Inject a custom clock for deterministic testing:

```ts
let currentTime = new Date('2025-01-01T00:00:00Z');

const testClock: WorkflowClock = {
  now: () => currentTime,
};

const runtime = new WorkflowRuntime({
  // ...
  clock: testClock,
});

// Advance time for testing
currentTime = new Date('2025-01-15T00:00:00Z');
```

## Observers

Observers receive a notification every time the runtime enters a new state. They are intended for cross-cutting concerns — audit logging, metrics, cache invalidation — that must not affect runtime correctness.

Both types are exported from `@duraflows/core`.

### Types

```ts
interface WorkflowObserver {
  readonly name: string;
  onEnter?(event: StateEnterEvent): void | Promise<void>;
}

interface StateEnterEvent {
  readonly workflowName: string;
  readonly instanceUuid: string;
  readonly state: string;
  readonly fromState: string | null;
  readonly toState: string;
  readonly transitionUuid: string;
  readonly triggerEvent: string | null;
  readonly context: Readonly<Record<string, unknown>>;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly triggerMetadata: Readonly<Record<string, unknown>>;
  readonly occurredAt: Date;
}
```

### Registration

Pass observers at construction time via `WorkflowRuntimeOptions.observers`, or register them dynamically with `runtime.addObserver()`:

```ts
const auditObserver: WorkflowObserver = {
  name: 'audit-trail',
  onEnter: async (event) => {
    await auditLog.record({
      instance: event.instanceUuid,
      state: event.state,
      at: event.occurredAt,
      transitionUuid: event.transitionUuid,
    });
  },
};

const runtime = new WorkflowRuntime({
  // ... other config ...
  observers: [auditObserver],
});

// Or register dynamically:
runtime.addObserver(auditObserver);
```

### Firing semantics

- Observers fire **post-commit** — only after the transaction that wrote the state entry has committed, and never if it rolls back. That guarantee holds whenever duraflows or an owner helper (`PgTransactionContext.transaction`, `KyselyTransactionContext.transaction`) owns the `COMMIT`. When the runtime owns the transaction, that is right after its own call. When the call is nested in your transaction, delivery depends on how that transaction was opened:
  - the runtime's own `transactionRunner.runInTransaction`, `PgTransactionContext.transaction` or `KyselyTransactionContext.transaction`: after your `COMMIT`;
  - a bare `PgTransactionContext.run` / `KyselyTransactionContext.run` seed, or `kyselyWorkflowProvidersFromTransaction`: when the seeded scope's promise resolves, which is **before** your `COMMIT`. Nothing fires if it rejects, but a later rollback of your transaction can't un-fire observers that already ran. They run while your transaction is still open, so a duraflows call an observer makes (a relay to the next state, say) joins your transaction as a savepoint and commits or rolls back with it. Such an observer must `await` that call: one it fires and forgets can still be running on your connection after you commit and release it;
  - a custom transaction runner without `afterCommit`: when the runtime's call returns.
- Observers fire **sequentially** in registration order.
- Each state entry fires observers **at-most-once**. If the process crashes between commit and the observer call, the event is skipped (no outbox pattern; at-least-once delivery is deferred to a future version).
- If an observer's `onEnter` throws, the error is caught and routed to
  `onObserverError` (default: `console.warn`). If the handler itself throws,
  the runtime falls back to the default handler and continues with the
  remaining observers — a throwing handler never rejects a committed
  operation. Observer errors do **not** cause rollback or affect runtime
  correctness.

### Snapshot guarantees

`context`, `metadata`, and `triggerMetadata` on the event are deep-cloned via `structuredClone` and deep-frozen at event time. Consumers may hold references to these objects indefinitely — mutations to the live instance after the event fires do not affect the snapshot.

`transitionUuid` on the event matches the `transitionUuid` on the `WorkflowExecutionContext` seen by commands that ran during that state entry, making it straightforward to correlate command results with observer events.

## Event idempotency

`WorkflowRuntimeOptions.idempotencyStore` is optional. `TriggerWorkflowEventInput` and handle options accept `idempotencyKey?: string` and `idempotencyFingerprint?: string`. Completed requests replay before current-definition resolution. Replay returns the original JSON result without commands, history, instance updates, or observers; `toState` may describe an earlier state. Success, routed failure, and guard rejection are recorded; exceptions/rollbacks leave no receipt. Keys and fingerprints compare exactly, including presence. See [Event idempotency](./event-idempotency.md) for validation, transaction-local reentry, normalization, and retention.
