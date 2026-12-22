# Workflow Definitions

For opt-in command checkpoints, worker retries and recovery across process restarts, see [Durable command progress](durable-execution.md). The single-transaction behavior described below applies to synchronous `triggerEvent()` calls.

A workflow definition is a plain TypeScript object that describes the states, events, commands, timeouts, and context of a workflow.

## WorkflowDefinition

```ts
interface WorkflowDefinition {
  name: string;
  version?: number;
  versionPolicy?: 'pinned' | 'latest';
  initialState: string;
  states: Record<string, WorkflowStateDefinition>;
}
```

| Property        | Type                                      | Required | Description                                                                                                                                    |
| --------------- | ----------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`          | `string`                                  | Yes      | Unique identifier for the workflow. Must be non-empty.                                                                                         |
| `version`       | `number`                                  | No       | Explicit definition version, defaulting to `1` when omitted. Must be a positive safe integer. See [Definition versions](#definition-versions). |
| `versionPolicy` | `"pinned" \| "latest"`                    | No       | Which definition governs existing instances, defaulting to `"pinned"`. See [Definition versions](#definition-versions).                        |
| `initialState`  | `string`                                  | Yes      | Name of the starting state. Must exist in `states`.                                                                                            |
| `states`        | `Record<string, WorkflowStateDefinition>` | Yes      | Map of state names to state definitions. At least one state required.                                                                          |

### Example

```ts
const workflow: WorkflowDefinition = {
  name: 'order',
  initialState: 'new',
  states: {
    new: {/* ... */},
    processing: {/* ... */},
    completed: {},
  },
};
```

## Definition versions

Every definition carries an explicit `version` (a positive integer, defaulting
to `1` when omitted):

```ts
const orderWorkflow: WorkflowDefinition = {
  name: 'order',
  version: 2,
  initialState: 'new',
  states: {/* ... */},
};
```

Bump `version` whenever the definition's content changes. At startup,
`WorkflowRuntime.initialize()` (invoked automatically by the NestJS module,
and lazily by the first operation otherwise) snapshots each registered
definition into the `workflow_definitions` table and compares content hashes:
re-registering a known version with changed content fails fast with
`WorkflowDefinitionError` instead of silently running drifted definitions.
The content hash deliberately excludes `version` (and `versionPolicy` --
see below) itself, so relabeling a version, or flipping its policy, without
changing anything else never trips the guard.

_(v7.2.0)_ A definition that has an own `"__proto__"` key anywhere -- a state,
event or context key, typically from `JSON.parse` -- hashes differently from
7.1, which silently dropped that content from the hash. On upgrade,
`initialize()` reports that such a definition's content changed without a
version bump, so bump its `version` when upgrading. Ordinary definitions hash
exactly as before.

Definitions are JSON. The definition stores persist them with
`JSON.stringify`, so use only strings, numbers, booleans, `null`, arrays and
plain objects anywhere in a definition, including state `context` defaults and
`metadata`. Write an ISO string, not a `Date`. _(v8.0.1)_ The content hash
covers that JSON form. A value with `toJSON` counts as what it serializes to
(a `Date` counts as its ISO string), so a snapshot read back from the store
hashes the same as the registered definition. Before 8.0.1 a `Date` hashed as
`{}`. As a result, an older version holding one could not be resolved from
the store again: every attempt failed with "stored version N differs from the
copy loaded earlier", retry or not. Ordinary JSON definitions hash exactly as
before.

Upgrading a definition that holds a `Date` (or another value with `toJSON`):
its stored rows still carry the old hash, so `initialize()` reports that its
content changed. Recompute the stored hashes with the exported
`computeDefinitionHash` once the new release is deployed. Then no version bump
is needed, and instances pinned to older Date-bearing versions resolve again:

```ts
import { computeDefinitionHash, type WorkflowDefinition } from '@duraflows/core';

const { rows } = await pool.query(
  'SELECT workflow_name, version, content_hash, definition_json FROM workflow_definitions',
);
for (const row of rows) {
  const contentHash = computeDefinitionHash(row.definition_json as WorkflowDefinition);
  if (contentHash !== row.content_hash) {
    await pool.query(
      'UPDATE workflow_definitions SET content_hash = $1 WHERE workflow_name = $2 AND version = $3',
      [contentHash, row.workflow_name, row.version],
    );
  }
}
```

Processes still running an older release compute the old hash. Once a row is
rehashed, those processes fail on that version. In a rolling deploy, bump the
`version` of each Date-bearing definition instead (and preferably replace the
`Date` with its ISO string). Rehash the older rows once no process runs the
old release.

Instances record the definition version that governs them
(`WorkflowInstance.definitionVersion`), and every history row records the
version that governed that transition.

### Pinned by default

Each instance executes the definition version it was stamped with, not
whatever is currently registered. When a newer version is deployed --
renaming a state, changing an event's target, removing a command -- an
instance already in flight keeps running the version it started on, loaded
from the stored snapshot in `workflow_definitions`. New instances always
start on the latest registered version.

Each operation on an instance pinned to an older version does one
`definitionStore.findByNameAndVersion()` read: the stored row is re-read on
every resolution, and the validated, compiled copy is reused only while its
content hash still matches.

Instances created before versioning existed (`definitionVersion: null`) are
the one exception: they resolve the latest registered definition and are
stamped with it on their next successful transition.

### `versionPolicy: "latest"`

Set `versionPolicy: "latest"` on a definition to run every instance of that
workflow on the currently registered definition instead, matching the
behavior of releases before 7.0.0:

```ts
const orderWorkflow: WorkflowDefinition = {
  name: 'order',
  version: 3,
  versionPolicy: 'latest',
  initialState: 'new',
  states: {/* ... */},
};
```

**The latest registered definition's `versionPolicy` governs every instance of
that workflow** -- it expresses the deployer's current intent, not a
per-instance setting. If an instance's current state does not exist in the
latest definition, it fails loudly with `IncompatibleDefinitionError` instead
of silently running on a definition that cannot describe it. An event that no
longer exists on a state it does have keeps surfacing as the existing
`InvalidEventError` -- only a missing _state_ is `IncompatibleDefinitionError`.

### Deploying a change safely

1. Bump `version` on the definition.
2. Keep the commands and guards the old version references registered --
   deleting one that a still-active pinned instance needs breaks it, and
   `WorkflowRuntime.initialize()`'s startup check (see
   [startup executability check](./core-runtime.md#startup-executability-check)) fails startup by
   default if you delete them too early. The same check also fails startup when
   a stored version that still has active instances is structurally invalid --
   for example a snapshot written by 6.x with a `$`-prefixed event name.
3. Once the old version has no active instances left, its commands and guards
   can be retired. Check with `runtime.listDefinitionVersions(name)`:

```ts
const versions = await runtime.listDefinitionVersions('order');
// [{ version: 1, activeInstances: 0, ... }, { version: 2, activeInstances: 42, ... }]
const drained = versions.filter((v) => v.version < 2 && v.activeInstances === 0);
```

With durable execution enabled, `activeInstances` also includes pending, running, and parked executions captured under each version. An instance counts once per version and can require both its stamped version and a different queued version. Stop accepting work under a version before using a zero count to retire its handlers. Custom durable adapters must implement `countInstancesUsingDefinition` for this inspection.

See [`listDefinitionVersions`](./core-runtime.md#listdefinitionversions) for
the full signature.

### Without a definition store

Definition-version pinning requires a `definitionStore`
(`WorkflowPersistenceProvider.definitionStore`). Without one, pinning is
inactive: every instance executes the latest registered definition,
regardless of `versionPolicy` or the version it was stamped with, and a
one-time warning is logged if any registered definition is pinned (the
default). The bundled `@duraflows/pg` and `@duraflows/kysely` providers
always supply a definition store, so this only matters for a custom adapter
that omits `definitionStore`.

### Limitation: timeout deadlines are not recomputed retroactively

A persisted deadline (`WorkflowInstance.expiresAt`) is recomputed only when a
state is next entered. If a newer version changes a state's timeout duration,
instances already waiting in that state keep their existing deadline; a
newly-entered instance (or one that re-enters the state) picks up the new
duration. Under `versionPolicy: "latest"`, an instance's _next_ transition
uses the new definition, but its current deadline is unaffected until then.

### Reserved event names

Event names starting with `$` are rejected by validation (`Event names
starting with "$" are reserved`). This keeps `$migrated` and future
system-generated events unambiguous -- don't name your own events `$foo`.

### Migrating instances

_(v7.1.0)_ `runtime.migrateInstances(input)` moves chosen instances from one
stored definition version to another. `versionPolicy: "latest"`
(see [above](#versionpolicy-latest)) already brings a fix to every in-flight
instance on its very next transition -- reach for `migrateInstances` instead
when that isn't enough: the change renames or removes a state (`"latest"`
throws `IncompatibleDefinitionError` for an instance sitting in one instead),
it needs to reshape context, only some of the workflow's instances should
move, or an old version can't be retired because its instances won't finish
on their own and draining isn't an option. Migration is **pure relabeling**:
no commands, guards or `onEnter` run, and `transformContext` is the one tool
for adjusting context.

**(v7.2.0) Three behavior changes reach every caller**, even a call that
passes none of the new inputs below:

1. `transformContext` returning an object whose prototype isn't a plain
   object prototype -- a `Date`, a `Map`, a class instance -- or one whose
   `toJSON` turns it into a non-object now fails that one instance with
   `transformContext must return a plain object` instead of storing whatever
   came back (non-objects and arrays were already rejected in 7.1). Plain
   objects from another realm, such as Jest's vm contexts, are accepted.
2. A `findInstanceUuids` page that isn't strictly ascending past the cursor,
   or that contains an entry that isn't a non-empty string, now
   interrupts the whole call (`MigrationInterruptedError`, below) instead of
   continuing on bad data; a page longer than the requested size is silently
   truncated to it.
3. A `findInstanceUuids` rejection while listing candidates now arrives
   wrapped as `MigrationInterruptedError`, with the original error as
   `cause`, instead of escaping unwrapped -- an `instanceof <YourStoreError>`
   check must test `error.cause`, not `error` itself.

`MigrateInstancesResult` also gains two required fields, `nextCursor` and
`warnings`: hand-built results, mocks and exact `toEqual` assertions on a
result need both.

Dry run first, then migrate in batches with a cursor, collecting what didn't
migrate:

```ts
import { MigrationInterruptedError, type MigrateInstancesResult } from '@duraflows/core';

const input = {
  workflowName: 'order',
  fromVersion: 3,
  toVersion: 4,
  stateMapping: { awaiting_review: 'awaiting_approval' },
  excludeStates: ['completed', 'cancelled'], // leave finished instances alone
};

// See what would happen first -- with the same filter as the real run.
const preview = await runtime.migrateInstances({ ...input, dryRun: true });
console.log(preview.migrated.length, preview.skipped, preview.failed, preview.warnings);

const skipped: MigrateInstancesResult['skipped'] = [];
const failed: MigrateInstancesResult['failed'] = [];
let cursor: string | undefined;
let interruptions = 0;
for (;;) {
  let batch: MigrateInstancesResult;
  try {
    batch = await runtime.migrateInstances({ ...input, limit: 500, cursor });
    interruptions = 0;
  } catch (error) {
    // Listing candidates failed: keep the partial result, resume where it stopped.
    if (!(error instanceof MigrationInterruptedError) || ++interruptions > 3) throw error;
    batch = error.result;
  }
  skipped.push(...batch.skipped);
  failed.push(...batch.failed);
  if (interruptions === 0 && batch.nextCursor === null) break; // every candidate examined
  cursor = batch.nextCursor ?? undefined;
}

// The cursor never re-examines a failure: retry those once by UUID.
if (failed.length > 0) {
  const retry = await runtime.migrateInstances({
    ...input,
    instanceUuids: failed.map((f) => f.uuid),
  });
  skipped.push(...retry.skipped);
  failed.splice(0, failed.length, ...retry.failed);
}
console.warn('left on v3:', skipped, failed);

// Confirm the version drained (see below for what one pass can't see).
const v3 = (await runtime.listDefinitionVersions('order')).find((v) => v.version === 3);
console.log(`v3 active instances: ${v3?.activeInstances ?? 0}`);
```

With a `cursor`, `nextCursor` from one call becomes the next call's
`cursor`, so every candidate is examined exactly once across the whole loop
and a skip or failure never makes it stop early. The flip side: a skipped or
failed instance is never re-examined either -- hence collecting both, and
retrying `failed` (an optimistic-lock conflict, or a database outage that
failed instances just before the listing itself threw) once by UUID after
the loop. `skipped` needs a fix first --
typically a `stateMapping` entry. One pass also can't see an instance
created on `fromVersion` behind the cursor, or one that moves into the
filter after the cursor passed it; confirm with
`runtime.listDefinitionVersions(name)` and run the loop again if anything
remains. Without a `cursor`, this is the 7.1 caveat, now scoped to
cursor-less calls: each call starts over from the lowest UUID, so a call
migrating nothing doesn't mean `fromVersion` has drained -- an instance that
can't be placed stays on `fromVersion` and is examined again by every later
call, letting enough of them starve migratable instances waiting further
along. If you expect many skips, fix them first -- the dry run lists them --
or drop `limit` entirely: one call without it pages through every candidate
internally and never revisits one.

**A stale target copy (v7.2.0).** Each migrated instance also writes
`toVersion`'s snapshot in its own transaction. If the stored row differs from
the copy the call loaded -- a cached copy of a row whose transaction rolled
back before different content was committed under that version -- the
instance fails with `stored version <v> differs from the copy loaded earlier
(...); retry to use the stored version`, and the cached copy is dropped. The
target is loaded once per call, so every later candidate in that same call
fails with the same message; the next call -- or the loop's post-loop retry
of `failed` by UUID -- re-reads and uses the stored version.

For each candidate instance:

- `states`/`excludeStates`, when given, are checked against its current
  state; a non-matching instance is skipped -- see below;
- its current state is looked up in `stateMapping`, or kept as-is when the
  target version has a state of the same name;
- an instance that can't be placed is skipped, with a reason -- see below --
  and stays on `fromVersion`, untouched;
- `transformContext`, when given, is called with a deep clone of the context
  and a frozen clone of the instance; it must be pure and return a plain
  object (its prototype `null` or any realm's `Object.prototype`) -- a
  `Date`, `Map`, array or class instance, or an object whose `toJSON` turns it
  into a non-object, fails the instance with
  `transformContext must return a plain object` _(v7.2.0)_ -- and the result
  is stored as its JSON round trip (a `Date` inside the object, for example,
  comes back as a string, not a `Date`);
- `expiresAt` is recomputed from `lastTransitionAt` and the target state's
  timeout, so time already spent waiting in the state is preserved rather
  than reset;
- `timeoutRetry` is cleared, so a parked instance becomes eligible again;
- no commands, guards or `onEnter` run;
- a `$migrated` history row is appended
  (`triggerMetadata: { source: "migration", fromVersion, toVersion }`), and
  observers fire with `triggerEvent: "$migrated"` after commit -- even when
  the state name didn't change.

**Observers see migrations too.** `$migrated` fires through the same
post-commit observer path as any other transition, so an observer with side
effects -- sending an email, publishing an integration event -- should
ignore it:

```ts
onEnter: async (event) => {
  if (event.triggerEvent === "$migrated") return;
  await sendCustomerEmail(event);
},
```

Candidates are every instance stamped with `fromVersion`, terminal
(completed) ones included -- unlike the startup executability check and
`listDefinitionVersions`, which only count active instances. A migration run
without `excludeStates` (or `instanceUuids`) therefore relabels completed
instances too, appending a `$migrated` history row and firing observers for
them; pass `excludeStates` -- e.g. `["completed", "cancelled"]` -- to leave
finished instances alone, or `instanceUuids` to scope to specific ones.

**Filtering by state (v7.2.0).** `states` (only these current states) and
`excludeStates` (never these) both apply to every candidate, however it was
found. Passed alongside
`instanceUuids`, they still run: an explicit UUID whose current state
doesn't pass is skipped with `state <s> is excluded by the state filter` and
still counts against `limit`, same as any other candidate. Passed without
`instanceUuids`, they're also forwarded to `instanceStore.findInstanceUuids`
as hints (see [Persistence](./persistence.md#workflowinstancestore)): a store
that honors them filters server-side, so an excluded instance is never
returned, never examined, and -- unlike the `instanceUuids` case -- neither
reported in the result nor counted against `limit` while paging. A store
that ignores the hints (honoring them is optional) still filters correctly,
just less efficiently, since the migrator re-checks the same condition
itself and skips a non-matching instance the ordinary way. `migrateInstances`
rejects an empty `states` up front (see the validation table in
[`migrateInstances()`](./core-runtime.md#migrateinstances)); `excludeStates`
may be empty (excludes nothing).

**Mapping into a state with an `onEnter` never happens.** If `stateMapping`
names a target state that has an `onEnter` in the target version,
`migrateInstances` throws before touching any instance. If an instance would
keep its current state name and that state has grown an `onEnter` in the
target version, the instance is skipped instead (see the table below).
Either way, migration never runs entry behaviour, so landing an instance
there would strand it.

**Skip reasons** (verbatim, `result.skipped[].reason`):

| Reason                                                               | When                                                                                                                        |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `not found`                                                          | The UUID doesn't exist                                                                                                      |
| `belongs to workflow <name>`                                         | The UUID belongs to a different workflow                                                                                    |
| `unstamped`                                                          | `definitionVersion` is `null` (a pre-5.0 instance)                                                                          |
| `on version <v>, not <fromVersion>`                                  | Already migrated, or re-stamped, since being listed -- or an explicit `instanceUuids` entry that was never on `fromVersion` |
| `state <s> is excluded by the state filter` _(v7.2.0)_               | Current state doesn't pass `states`/`excludeStates`                                                                         |
| `state <s> has no mapping and does not exist in version <toVersion>` | No `stateMapping` entry, and no same-named state in the target                                                              |
| `state <s> has an onEnter in version <toVersion>`                    | Keeps its name, but that state now has an `onEnter`                                                                         |

**Batching with `limit` and `cursor`.** `limit` caps how many candidates one
call examines -- skipped and failed instances count against it too, not just
migrated ones (filtered-out instances count too, unless the store filters
them out server-side -- see "Filtering by state" above). Within one call, a
candidate is never revisited: paging always moves strictly past the last
UUID examined. `result.nextCursor` carries that
progress out to the caller -- the last UUID examined when the call stopped
at `limit`, or `null` when every candidate was examined or `instanceUuids`
was given. Pass it back as the next call's `cursor` (see the loop example
above) and paging resumes exactly there, so a skipped or failed instance is
never revisited across calls either. Omit `cursor` and each call still
starts over from the lowest UUID -- the 7.1 caveat -- so a skipped or failed
instance stays on `fromVersion` and is examined, and counted against
`limit`, again by the next call with the same input.

Dropping `limit` avoids batching altogether -- one call pages through every
candidate internally and never revisits one -- at the cost of holding the
whole result (every migrated, skipped and failed entry) in memory for as
long as that one call runs.

**Result fields.** `warnings` lists non-fatal problems with `toVersion` --
currently just one case, `version <toVersion> references unregistered
commands [<name>, ...], guards [<name>, ...]` (either list omitted when
empty) when the target definition references a command or guard this
process hasn't registered; migration still runs, since it never calls them.
`nextCursor` is covered above.

**`MigrationInterruptedError` (v7.2.0).** Thrown instead of returning when
_listing_ candidates itself fails -- the store's `findInstanceUuids`
rejected, or returned a page that isn't strictly ascending past the cursor
or that isn't made only of non-empty strings (see
[`migrateInstances()`](./core-runtime.md#migrateinstances) for exact page
requirements). It is never thrown for a per-instance problem -- a throwing
`transformContext`, an optimistic-lock conflict, a database error migrating
one instance -- those land in `result.failed` and the batch continues.
`error.result` is the same shape `migrateInstances` would otherwise have
returned, complete up to the interruption; `error.result.nextCursor` is the
last UUID examined, or the input `cursor` (`null` without one) if none was
examined yet. `error.cause` is the original error -- a store rejection, or
the `WorkflowError` the migrator itself threw over a bad page -- so an
`instanceof <YourStoreError>` check must test `error.cause`, not `error`.
To resume, keep `error.result`'s `skipped` and `failed` -- a resumed call
won't examine them again -- and call again with
`cursor: error.result.nextCursor ?? undefined`, capping consecutive retries;
the batch loop above does exactly that.

A workflow's `fromVersion` won't drain, batched or not, while any worker's
in-code registered `version` is still `fromVersion`: `createInstance()`
always stamps new instances with the latest version a worker has registered,
so such a worker keeps handing the migration fresh candidates on the very
version it's meant to be leaving. Deploy `toVersion` to every worker before
expecting a migration loop to reach zero.

**Rescue cases.** Migration reads only the instance's current state name and
the _target_ version, never the old version's snapshot, so it rescues
instances a normal pinned read can't reach: a missing or structurally
invalid stored snapshot for `fromVersion`, an instance that throws
`IncompatibleDefinitionError` under `versionPolicy: "latest"` because its
state no longer exists, and instances parked after too many failed timeouts.
Migration runs even while `initialize()`'s
[startup executability check](./core-runtime.md#startup-executability-check)
is failing for the workflow -- fixing that is often exactly what a migration
is for.

**When the check blocks boot entirely.** That only helps once
`migrateInstances` itself runs. NestJS's `WorkflowRuntimeInitializer` (and
any app that calls `await runtime.initialize()` at boot) awaits the _full_
`initialize()`, check included; with `onUnresolvable: "fail"` a failing check
stops the app from booting, so `WorkflowService.migrateInstances` /
`runtime.migrateInstances` is never reached through it. Either:

- run the migration from a one-off script that builds its own
  `WorkflowRuntime` against the same persistence, definitions and
  **observers** as the app and calls `migrateInstances` directly, without
  calling `initialize()` first -- passing the app's own observers means
  audit and projection observers still see the `$migrated` events; or
- deploy temporarily with `onUnresolvable: "warn"`, migrate, then restore
  `"fail"`.

**Adapters without `findInstanceUuids`.** The optional
`WorkflowInstanceStore.findInstanceUuids` (see
[Persistence](./persistence.md#workflowinstancestore)) is how
`migrateInstances` finds candidates on its own. An adapter that doesn't
implement it must pass `instanceUuids` explicitly; without either,
`migrateInstances` throws before touching anything.

See [`migrateInstances()`](./core-runtime.md#migrateinstances) for the full
signature, the upfront validation table and the result shape.

### Upgrading to 7.0.0

In 6.x every transition re-stamped an instance with the then-latest version,
so an instance that has sat idle since an earlier version bump is still
stamped with that older version. From the first 7.0.0 deploy -- even with no
definition change -- such instances execute that older version's rules
(loaded from its stored snapshot), without any fix made in a later version.

Before upgrading, see which versions your instances are on (PostgreSQL):

```sql
select workflow_name, definition_version, count(*)
from workflow_instances group by 1, 2 order by 1, 2;
```

Compare each row with the workflow's current in-code `version`: instances on
an older version revert to that version's rules. Instances resting in a
terminal state never execute again, and `null` rows (created before 5.0)
resolve the latest version, so neither matters.

- **Keep 6.x behavior** for a workflow by setting `versionPolicy: "latest"`
  on its definition -- see [`versionPolicy: "latest"`](#versionpolicy-latest).
- **Expect the startup check to trip.** The most likely first-deploy failure
  is the [startup executability check](./core-runtime.md#startup-executability-check)
  finding an old version with active instances that references commands or
  guards deleted long ago (or whose snapshot is now invalid, e.g. a
  `$`-prefixed event name). Either re-register what is missing until that
  version drains, or set `versionPolicy: "latest"`. `onUnresolvable: "warn"`
  only moves the failure to runtime: those instances throw, and the timeout
  sweep backs off and eventually parks them.
- **Call `initialize()` at boot.** Without it the check runs lazily, and a
  failure fails every `createInstance()`, `triggerEvent()`,
  `processExpiredWorkflows()` and `rearmTimeout()` call -- for every workflow
  -- until it is fixed. The NestJS module calls `initialize()` during module
  init.
- **Mixed 6.x / 7.0 workers.** 6.x workers always run the latest registered
  definition and re-stamp instances to it. Deploy 7.0.0 to every worker with
  _unchanged_ definitions first; bump a definition's `version` only once
  every worker runs 7.0.
- **Rolling back within 7.x.** A rollback build that lacks commands or guards
  a newer version's active instances reference fails startup; set
  `onUnresolvable: "warn"` on the rollback build.
- **Custom persistence adapters** must implement
  `WorkflowInstanceStore.countInstances()` and, if they provide a definition
  store, `WorkflowDefinitionStore.listVersions()` -- see
  [Writing a Custom Adapter](./persistence.md#writing-a-custom-adapter).
- **Event names starting with `$` are rejected** -- see
  [Reserved event names](#reserved-event-names).
- **Apply migration `006`** (recommended, not required) -- see
  [Definition version index](./persistence.md#definition-version-index).
- **Instances stuck on an old version** don't have to wait for it to drain --
  see [Migrating instances](#migrating-instances).

## WorkflowStateDefinition

```ts
interface WorkflowStateDefinition {
  context?: Record<string, unknown>;
  events?: Record<string, WorkflowEventDefinition>;
  onEnter?: WorkflowOnEnterDefinition;
  metadata?: Record<string, unknown>;
}
```

| Property   | Type                                      | Required | Description                                                  |
| ---------- | ----------------------------------------- | -------- | ------------------------------------------------------------ |
| `context`  | `Record<string, unknown>`                 | No       | Values merged into workflow context when entering this state |
| `events`   | `Record<string, WorkflowEventDefinition>` | No       | Events available from this state                             |
| `onEnter`  | `WorkflowOnEnterDefinition`               | No       | Auto-fire behavior when this state is entered                |
| `metadata` | `Record<string, unknown>`                 | No       | Arbitrary state metadata                                     |

A state with no `events` (or an empty `events` map) is a **terminal state**, whether or not it has an `onEnter`: no event can move an instance resting there. An `onEnter` runs only on entry, inside the transition that entered the state -- so a no-events state whose `onEnter` has a `targetState` is passed through, not rested in -- and an instance resting in a terminal state never executes its definition again. This terminal-state rule governs stamped-instance counts in `listDefinitionVersions` and the [startup executability check](./core-runtime.md#startup-executability-check). Version inspection additionally counts active queued snapshots. `toMermaidDiagram` draws end-node edges by a different rule: it also excludes states whose `onEnter` has a `targetState`, since the diagram shows where a flow ends rather than where an instance can rest.

When a workflow enters a state, the `context` values defined on that state are **merged** into the instance's context (existing keys are preserved, matching keys are overwritten). This is useful for setting state-derived values like status flags.

### Example

```ts
states: {
  processing: {
    context: { status: "in_progress" },
    events: {
      Complete: { targetState: "completed" },
      Fail: { targetState: "failed" },
    },
    metadata: { displayName: "Processing" },
  },
  completed: {
    context: { status: "done" },
  },
}
```

## WorkflowOnEnterDefinition

Defines behavior that fires automatically when a workflow enters a state. This enables running commands on entry and chaining state transitions (e.g., an intermediate state that auto-transitions after executing commands).

```ts
interface WorkflowOnEnterDefinition {
  targetState?: string;
  errorState?: string;
  commands?: WorkflowCommandRef[];
  metadata?: Record<string, unknown>;
}
```

| Property      | Type                      | Required | Description                                                                       |
| ------------- | ------------------------- | -------- | --------------------------------------------------------------------------------- |
| `targetState` | `string`                  | No       | State to transition to after commands succeed. Must reference a valid state name. |
| `errorState`  | `string`                  | No       | State to transition to if a command fails. Must reference a valid state name.     |
| `commands`    | `WorkflowCommandRef[]`    | No       | Ordered list of commands to execute on entry.                                     |
| `metadata`    | `Record<string, unknown>` | No       | Arbitrary metadata.                                                               |

### onEnter Behavior

| Scenario                                 | Outcome                                               |
| ---------------------------------------- | ----------------------------------------------------- |
| Commands succeed + `targetState` defined | Transitions to `targetState`                          |
| Commands succeed + no `targetState`      | Stays in current state (commands ran as side effects) |
| Command fails + `errorState` defined     | Transitions to `errorState`                           |
| Command fails + no `errorState`          | Throws `CommandFailureError`, transaction rolls back  |
| No commands + `targetState` defined      | Transitions to `targetState` immediately              |

### Chaining

If the `targetState` (or `errorState`) also has an `onEnter`, the chain continues automatically. Each hop produces its own history record with `eventName: "onEnter"` and `triggerMetadata: { source: "onEnter" }`.

The entire chain runs inside a single transaction. `triggerEvent()` returns only the **final landing state** -- intermediate hops are visible in the history table.

Each hop is applied before the next state's `onEnter` commands run. Those commands therefore see the `context` of the state they are running in, including that state's declared `context` values. Each observer event carries the context as it was on entry to its own state, without writes from commands that ran later in the chain.

A runtime depth guard (configurable via `maxOnEnterDepth`, default 10) prevents infinite chains. Static cycle detection at registration time also catches cycles in `onEnter` graphs.

### Examples

**Auto-transition (gateway state):**

```ts
states: {
  validating: {
    onEnter: {
      targetState: "validated",
      commands: [{ name: "runValidation" }],
    },
  },
  validated: {},
}
```

**Side-effect only (no transition):**

```ts
states: {
  active: {
    onEnter: {
      commands: [{ name: "sendActivationNotification" }],
    },
    events: { /* ... */ },
  },
}
```

**Error branching:**

```ts
states: {
  processing: {
    onEnter: {
      targetState: "done",
      errorState: "failed",
      commands: [{ name: "processPayment" }],
    },
  },
  done: {},
  failed: {},
}
```

**Multi-hop chain:**

```ts
states: {
  initializing: {
    onEnter: {
      targetState: "provisioning",
      commands: [{ name: "allocateResources" }],
    },
  },
  provisioning: {
    onEnter: {
      targetState: "ready",
      commands: [{ name: "configureService" }],
    },
  },
  ready: { /* terminal or has events */ },
}
```

## WorkflowEventDefinition

```ts
interface WorkflowEventDefinition {
  targetState?: string;
  errorState?: string;
  commands?: WorkflowCommandRef[];
  timeout?: WorkflowTimeoutDefinition;
  metadata?: Record<string, unknown>;
}
```

| Property      | Type                        | Required | Description                                                                                                             |
| ------------- | --------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------- |
| `targetState` | `string`                    | No       | State to transition to on success. Must reference a valid state name.                                                   |
| `errorState`  | `string`                    | No       | State to transition to on command failure. Must reference a valid state name.                                           |
| `commands`    | `WorkflowCommandRef[]`      | No       | Ordered list of commands to execute when the event is triggered.                                                        |
| `guard`       | `WorkflowGuardRef`          | No       | Optional precondition. Evaluated before commands run; if it returns `false`, no commands run and no transition happens. |
| `timeout`     | `WorkflowTimeoutDefinition` | No       | Timeout configuration for automatic triggering. At most one event per state may define a timeout.                       |
| `metadata`    | `Record<string, unknown>`   | No       | Arbitrary event metadata.                                                                                               |

An event must define at least one of `targetState`, `errorState`, or `commands`. A completely empty event is rejected as a declarative no-op.

### WorkflowGuardRef

```ts
interface WorkflowGuardRef {
  name: string; // resolved against the WorkflowGuardRegistry
  metadata?: Record<string, unknown>; // surfaces as ctx.commandMetadata inside evaluate()
}
```

A guard is a pure predicate that decides whether an event may fire. Register a `WorkflowGuard` (matching `name`) in the runtime's guard registry; the executor calls `evaluate(subject, ctx)` before any commands. A `false` result short-circuits the event with `outcome: "guard-rejected"` and no state change.

> **Guards must be pure.** A guard's `evaluate` should be a read-only predicate: inspect the subject and context, return a boolean. Do not mutate the subject, do not call external services, do not write to databases. Side effects belong in commands, which run after the guard passes. Guards may be re-evaluated (for example, if a timeout sweep retries an instance) and any side effects performed inside them will repeat without compensation. If you need to call an external system to make the decision, do that work in a command on a prior transition and stash the result in `context` for the guard to read.

```ts
const definition: WorkflowDefinition = {
  name: 'lifecycle-wf',
  initialState: 'draft',
  states: {
    draft: {
      events: {
        submit: {
          guard: { name: 'submitterIsVerified' },
          targetState: 'submitted',
          commands: [{ name: 'validate' }],
        },
      },
    },
    submitted: {},
  },
};
```

### Event Shapes

The runtime supports several event shapes:

- **Transitioning event** (`targetState` + optionally `commands`): runs commands, then transitions to `targetState` on success. On failure, routes to `errorState` if defined, else throws `CommandFailureError`.
- **Command-only event** (`commands`, no `targetState` or `errorState`): runs commands, stays in current state on success. Throws `CommandFailureError` if a mandatory command fails.
- **Failure-only event** (`errorState` + `commands`, no `targetState`): stays in current state on success, routes to `errorState` on command failure.
- **Transitioning with recovery** (`targetState` + `errorState` + `commands`): transitions to `targetState` on success, routes to `errorState` on failure.

### Event Outcome Rules

| Scenario                                                  | Outcome   | Transition                                                  |
| --------------------------------------------------------- | --------- | ----------------------------------------------------------- |
| No commands defined                                       | `success` | Transitions to `targetState` (if defined), else stays put   |
| All commands return `{ ok: true }`                        | `success` | Transitions to `targetState` (if defined), else stays put   |
| Any command returns `{ ok: false }`, `errorState` defined | `failure` | Transitions to `errorState`                                 |
| Any command returns `{ ok: false }`, no `errorState`      | --        | Throws `CommandFailureError`, no transition                 |
| Any command throws an exception                           | --        | Exception propagates, no transition, transaction rolls back |

### Examples

**Simple transitioning event (no commands):**

```ts
PaymentReceived: {
  targetState: "paid",
}
```

**Event with commands and error branching:**

```ts
Export: {
  targetState: "exported",
  errorState: "export_failed",
  commands: [
    { name: "validateInventory" },
    { name: "sendToWarehouse" },
    { name: "notifyCustomer" },
  ],
}
```

Commands execute sequentially. If `validateInventory` fails, `sendToWarehouse` and `notifyCustomer` are skipped and the workflow transitions to `export_failed`.

**Command-only event (no state change on success):**

```ts
Ping: {
  commands: [{ name: "emitPing" }],
}
```

The workflow stays in its current state after the event. Use this for side effects that don't change state.

**Failure-only event (error routing, no success transition):**

```ts
TryProcess: {
  errorState: "failed",
  commands: [{ name: "riskyOperation" }],
}
```

On success the workflow stays in its current state; on failure it routes to `failed`.

**Timeout event:**

```ts
AutoClose: {
  targetState: "closed",
  timeout: { afterDays: 30 },
}
```

## WorkflowCommandRef

```ts
interface WorkflowCommandRef {
  name: string;
  metadata?: Record<string, unknown>;
}
```

| Property   | Type                      | Required | Description                                                                                                                                                                                                                                                                                    |
| ---------- | ------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`     | `string`                  | Yes      | Stable name that maps to a registered `WorkflowCommand` implementation. In NestJS, use the [`@WorkflowCommand` decorator](nestjs-integration.md#workflowcommand-decorator) or explicit `commands` array to register implementations. Without NestJS, use `InMemoryCommandRegistry.register()`. |
| `metadata` | `Record<string, unknown>` | No       | Arbitrary per-invocation metadata. Delivered to the command handler as `ctx.commandMetadata` (deep-cloned and deep-frozen). Each command in a chain receives its own copy, independent of any other command's metadata.                                                                        |

### Example

```ts
commands: [{ name: 'chargePayment' }, { name: 'sendReceipt', metadata: { template: 'premium' } }];
```

## WorkflowTimeoutDefinition

```ts
interface WorkflowTimeoutDefinition {
  afterMinutes?: number;
  afterHours?: number;
  afterDays?: number;
}
```

All fields are **additive**. The total timeout duration is the sum of all defined fields.

| Property       | Type     | Multiplier | Description |
| -------------- | -------- | ---------- | ----------- |
| `afterMinutes` | `number` | 60,000     | Minutes     |
| `afterHours`   | `number` | 3,600,000  | Hours       |
| `afterDays`    | `number` | 86,400,000 | Days        |

The minimum granularity is minutes. Timeout processing depends on an external scheduler (cron job, NestJS `@Cron`, etc.) polling for expired instances, so sub-minute precision is not meaningful.

**Rules:**

- At least one field must be defined.
- All defined fields must be positive finite numbers. Fractions are allowed
  (`{ afterHours: 0.5 }`).
- The total duration must not exceed `MAX_TIMEOUT_MS` (exported from
  `@duraflows/core`): 1e15 ms, about 31,700 years. The deadline is
  `now + duration`, and a JavaScript `Date` only reaches 8.64e15 ms from the
  epoch, so a longer duration would produce an Invalid Date that PostgreSQL
  rejects on every write arming the timeout. As a last line of defense, the
  runtime throws a `WorkflowError` rather than persist an out-of-range deadline
  from a definition that skipped validation.
- At most **one event per state** may define a timeout.

### Examples

```ts
// 30 minutes
timeout: { afterMinutes: 30 }

// 1 day and 12 hours
timeout: { afterDays: 1, afterHours: 12 }

// 3 days
timeout: { afterDays: 3 }
```

## Context and Metadata

Every workflow instance carries two data stores. Understanding the difference is essential:

### Metadata -- Immutable Identity

**Metadata** is set once at instance creation and never modified by the runtime. It answers: _"What domain entity does this workflow belong to?"_

```ts
const instance = await runtime.createInstance({
  workflowName: 'order',
  metadata: { orderId: 'ORD-123', customerId: 'CUST-456' },
});

// instance.metadata → { orderId: "ORD-123", customerId: "CUST-456" }
// This never changes, no matter how many transitions occur.
```

Use metadata for lookup keys, external IDs, and anything that should remain constant for the lifetime of the instance. Commands can **read** metadata but cannot modify it.

Persisted in `workflow_instances.metadata_json`.

### Context -- Mutable Working Memory

**Context** is the workflow's mutable state that accumulates data over its lifetime. It has three sources:

1. **Seeded at creation** -- initial values passed via `createInstance({ context: { ... } })`
2. **Merged on state entry** -- values defined in `WorkflowStateDefinition.context` are merged when entering a state
3. **Written by commands** -- command handlers can read and write `context` during execution

```ts
// 1. Seeded at creation
const instance = await runtime.createInstance({
  workflowName: "order",
  context: { priority: "high" },
});
// context → { priority: "high", paymentStatus: "pending" }
//           (seeded value)        (merged from "new" state definition)

// 2. State definition merges on entry
states: {
  new: {
    context: { paymentStatus: "pending" },
  },
  paid: {
    context: { paymentStatus: "confirmed" },
  },
}

// 3. Commands write during execution
class ChargePaymentCommand implements WorkflowCommand<Order> {
  async execute(subject: Order, ctx: WorkflowExecutionContext) {
    const charge = await this.gateway.charge(subject.total);
    ctx.context.chargeId = charge.id;          // written to context
    ctx.context.chargedAt = ctx.now.toISOString();
    return { ok: true };
  }
}
```

**Merge order during a transition:**

1. Commands run and may mutate `context`
2. Workflow transitions to the new state
3. The new state's `context` values are merged on top

This means state-defined context values take precedence over command writes for the same key. If a command sets `paymentStatus = "processing"` and the target state defines `paymentStatus: "confirmed"`, the final value is `"confirmed"`.

A state's own `onEnter` commands are different: they run **after** the state has been entered, so its `context` values are already merged and the commands' writes win. If `paid` declares `paymentStatus: "confirmed"` and its `onEnter` command sets `paymentStatus = "reconciled"`, the final value is `"reconciled"`.

An event that succeeds and declares no `targetState` stays in its state without re-entering it: the state's `context` is not merged again, and what the commands wrote is kept. An explicit `targetState` naming the current state is a re-entry and does merge it.

Persisted in `workflow_instances.context_json`.

### Comparison

|                                   | Metadata                            | Context                                   |
| --------------------------------- | ----------------------------------- | ----------------------------------------- |
| **Purpose**                       | Identity / lookup keys              | Working memory                            |
| **Set at creation**               | Yes                                 | Yes                                       |
| **Modified by state transitions** | No                                  | Yes (state context merged)                |
| **Writable by commands**          | No (read-only)                      | Yes                                       |
| **Typical contents**              | `orderId`, `customerId`, `tenantId` | `paymentStatus`, `chargeId`, `retryCount` |
| **Persisted in**                  | `metadata_json`                     | `context_json`                            |

### Accessing from Commands

Both `context` and `metadata` are available on the `WorkflowExecutionContext` passed to every command:

```ts
class MyCommand implements WorkflowCommand<Order> {
  async execute(subject: Order, ctx: WorkflowExecutionContext) {
    // Read immutable metadata
    const orderId = ctx.metadata.orderId as string;

    // Read and write mutable context
    const retryCount = (ctx.context.retryCount as number) ?? 0;
    ctx.context.retryCount = retryCount + 1;
    ctx.context.lastAttempt = ctx.now.toISOString();

    return { ok: true };
  }
}
```

## Validation Rules

The `WorkflowValidator` checks:

1. `name` must be a non-empty string
2. `states` must be an object with at least one entry
3. `initialState` must exist in `states`
4. Every `targetState` and `errorState` must reference valid state names (in events and `onEnter`)
5. Events must define at least one of `targetState`, `errorState` or `commands`
6. At most one event per state may define a `timeout`
7. A `guard` must be an object with a non-empty `name`, and so must every command reference
8. Unknown properties give a warning with `code: 'unknown-property'`, because a misspelled `guard` leaves its event unguarded. Without an `onValidationWarning` callback, `InMemoryDefinitionRegistry` logs these with `console.warn`
9. Timeout duration fields must be positive finite numbers, and their total at most `MAX_TIMEOUT_MS` (1e15 ms, about 31,700 years)
10. At least one timeout duration field must be defined
11. All command names referenced in events and `onEnter` must exist in the set of known commands (when `knownCommandNames` validation option is provided)
12. No cycles in the `onEnter` graph (static DFS-based cycle detection)
13. The shape is well-formed: the definition, each state, `onEnter`, `events`, each event, each command reference and each `timeout` must be objects, and `commands` must be an array

The validator never throws: any input -- including malformed JSON read back
from a definition store, such as a row without `states` -- produces
validation errors. A malformed stored snapshot is therefore reported like any
other invalid one: by the [startup executability check](./core-runtime.md#startup-executability-check)
(which `onUnresolvable: "warn"` downgrades to a warning) and, when an instance
pinned to it executes, as `WorkflowDefinitionError: stored version N is invalid: ...`.

Validation runs automatically at **registration time** when calling `InMemoryDefinitionRegistry.register()` (if a `WorkflowValidator` was provided as a constructor dependency). Invalid definitions fail at startup, not at runtime.

Additionally, if `knownCommandNames` is provided in the validation options, the validator cross-checks all command name references against the set of registered commands (rule 9).

The cycle detection (rule 10) builds a directed graph from each state's `onEnter.targetState` and `onEnter.errorState` edges and reports the first cycle found (e.g., `"Cycle detected in onEnter chain: A -> B -> A"`).

## Complete Example

```mermaid
flowchart TB

    classDef stateNode fill:#f1f5f9,stroke:#64748b,stroke-width:2px,color:#1e293b,font-size:20px

    _start@{ shape: sm-circ }
    new["<b>new</b>"]:::stateNode
    exportable["<b>exportable</b>"]:::stateNode
    exported["<b>exported</b>"]:::stateNode
    delivered["<b>delivered</b>"]:::stateNode
    closed["<b>closed</b>"]:::stateNode
    cancelled["<b>cancelled</b>"]:::stateNode
    export_failed["<b>export_failed</b>"]:::stateNode
    return_in_progress["<b>return_in_progress</b>"]:::stateNode
    returned["<b>returned</b>"]:::stateNode
    _end@{ shape: framed-circle }

    _start --> new

    new__PaymentReceived(["PaymentReceived"])
    new --> new__PaymentReceived
    new__PaymentReceived --> exportable
    new__Cancel(["Cancel"])
    new --> new__Cancel
    new__Cancel --> cancelled

    exportable__Export(["Export"])
    exportable --> exportable__Export
    exportable__Export --> exported
    exportable__Export --> export_failed

    exported__Deliver(["Deliver"])
    exported --> exported__Deliver
    exported__Deliver --> delivered

    delivered__AutoClose(["AutoClose ⧖14d"])
    delivered --> delivered__AutoClose
    delivered__AutoClose --> closed
    delivered__ReturnRequested(["ReturnRequested"])
    delivered --> delivered__ReturnRequested
    delivered__ReturnRequested --> return_in_progress

    export_failed__RetryExport(["RetryExport"])
    export_failed --> export_failed__RetryExport
    export_failed__RetryExport --> exportable

    return_in_progress__ReturnCompleted(["ReturnCompleted"])
    return_in_progress --> return_in_progress__ReturnCompleted
    return_in_progress__ReturnCompleted --> returned

    closed --> _end
    cancelled --> _end
    returned --> _end

    linkStyle 0,1,3,5,8,10,12,14,16,18,19,20 stroke-width:3px
    linkStyle 2,4,6,9,11,13,15,17 stroke:#22c55e,stroke-width:3px
    linkStyle 7 stroke:#dc3545,stroke-width:3px,stroke-dasharray:5
```

```ts
import type { WorkflowDefinition } from '@duraflows/core';

export const orderWorkflow: WorkflowDefinition = {
  name: 'order',
  initialState: 'new',
  states: {
    new: {
      context: { paymentStatus: 'pending', shipmentStatus: 'reserved', isActive: true },
      events: {
        PaymentReceived: {
          targetState: 'exportable',
        },
        Cancel: {
          targetState: 'cancelled',
        },
      },
    },
    exportable: {
      context: { paymentStatus: 'paid', shipmentStatus: 'exportable' },
      events: {
        Export: {
          targetState: 'exported',
          errorState: 'export_failed',
          commands: [{ name: 'exportToWarehouse' }, { name: 'issueVoucher' }],
        },
      },
    },
    exported: {
      context: { shipmentStatus: 'shipped' },
      events: {
        Deliver: { targetState: 'delivered' },
      },
    },
    delivered: {
      context: { shipmentStatus: 'delivered', isActive: false },
      events: {
        AutoClose: {
          targetState: 'closed',
          timeout: { afterDays: 14 },
        },
        ReturnRequested: {
          targetState: 'return_in_progress',
        },
      },
    },
    closed: {},
    cancelled: {
      context: { isActive: false },
    },
    export_failed: {
      events: {
        RetryExport: {
          targetState: 'exportable',
        },
      },
    },
    return_in_progress: {
      events: {
        ReturnCompleted: {
          targetState: 'returned',
          commands: [{ name: 'processRefund' }],
        },
      },
    },
    returned: {
      context: { isActive: false },
    },
  },
};
```
