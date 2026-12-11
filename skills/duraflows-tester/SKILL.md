---
name: duraflows-tester
description: 'Provides testing patterns for duraflows workflows. Use when writing tests for WorkflowDefinition objects, WorkflowCommand handlers, workflow lifecycle, timeout processing, onEnter chains, or any code that imports from @duraflows/core, @duraflows/pg, or @duraflows/nestjs in test files.'
---

# duraflows Testing Guide

Testing patterns for duraflows workflows using Vitest. Covers clock injection, in-memory stores, command mocking, timeout simulation, and assertion patterns.

---

Transaction/rollback guidance for synchronous events applies to `triggerEvent()`. For independently committed command checkpoints, use the durable command progress section below; prior queued command effects cannot be rolled back with a later command.

## Test Framework

duraflows uses **Vitest** with global test APIs (`describe`, `it`, `expect`, `vi`).

```ts
import { describe, it, expect, beforeEach } from 'vitest';
```

---

## In-Memory Test Doubles

Use these in-memory implementations instead of PostgreSQL for unit and integration tests. Define them locally in your test file or in a shared test helper.

> **For adapter authors:** if you're testing a custom `WorkflowInstanceStore` implementation (Prisma, Drizzle, TypeORM, Kysely, etc.), use the v1.0.0 conformance suite instead — see [Adapter Conformance](#adapter-conformance-v100). It exercises the persistence contract more thoroughly than the doubles below.

### InMemoryInstanceStore

```ts
import { WorkflowError, type WorkflowInstanceStore, type WorkflowInstance } from '@duraflows/core';

class InMemoryInstanceStore implements WorkflowInstanceStore {
  private readonly instances = new Map<string, WorkflowInstance>();

  async create(instance: WorkflowInstance): Promise<void> {
    this.instances.set(instance.uuid, structuredClone(instance));
  }

  async findByUuid(uuid: string): Promise<WorkflowInstance | null> {
    const inst = this.instances.get(uuid);
    return inst ? structuredClone(inst) : null;
  }

  async lockByUuid(uuid: string): Promise<WorkflowInstance | null> {
    return this.findByUuid(uuid); // no real locking needed in memory
  }

  // Optimistic locking, as the SQL adapters do it: the runtime pre-increments
  // `version`, so the stored row must still be at `version - 1`. `metadata` is
  // immutable, so keep the stored copy.
  async update(instance: WorkflowInstance): Promise<void> {
    const existing = this.instances.get(instance.uuid);
    const expectedVersion = instance.version - 1;
    if (!existing || existing.version !== expectedVersion) {
      throw new WorkflowError(
        `Optimistic locking failure: workflow instance "${instance.uuid}" was modified concurrently (expected version ${expectedVersion})`,
      );
    }
    this.instances.set(
      instance.uuid,
      structuredClone({ ...instance, metadata: existing.metadata }),
    );
  }

  // Due: expired, not parked (v6.0.0), and no retry scheduled or the retry is due.
  // Ordered by the retry time when one is scheduled, otherwise expiresAt.
  async findExpired(limit: number, now: Date): Promise<WorkflowInstance[]> {
    const dueAt = (inst: WorkflowInstance) =>
      (inst.timeoutRetry?.retryAt ?? inst.expiresAt!).getTime();
    return [...this.instances.values()]
      .filter(
        (inst) =>
          inst.expiresAt !== null &&
          inst.expiresAt < now &&
          !inst.timeoutRetry?.parkedAt &&
          (!inst.timeoutRetry?.retryAt || inst.timeoutRetry.retryAt < now),
      )
      .sort((a, b) => dueAt(a) - dueAt(b))
      .slice(0, limit)
      .map((inst) => structuredClone(inst));
  }

  // (v6.0.0) Required: parked instances, oldest-parked first (ties by uuid).
  async findParkedTimeouts(options: {
    limit: number;
    workflowName?: string;
  }): Promise<WorkflowInstance[]> {
    return [...this.instances.values()]
      .filter((inst) => inst.timeoutRetry?.parkedAt)
      .filter(
        (inst) => options.workflowName === undefined || inst.workflowName === options.workflowName,
      )
      .sort(
        (a, b) =>
          a.timeoutRetry!.parkedAt!.getTime() - b.timeoutRetry!.parkedAt!.getTime() ||
          a.uuid.localeCompare(b.uuid),
      )
      .slice(0, options.limit)
      .map((inst) => structuredClone(inst));
  }

  // (v7.0.0) Required on every adapter, not just ones with a definitionStore.
  // Backs the startup executability check and listDefinitionVersions().
  // An empty excludeStates must exclude nothing.
  async countInstances(options: {
    workflowName: string;
    definitionVersion: number;
    excludeStates: readonly string[];
  }): Promise<number> {
    return [...this.instances.values()].filter(
      (inst) =>
        inst.workflowName === options.workflowName &&
        inst.definitionVersion === options.definitionVersion &&
        !options.excludeStates.includes(inst.currentState),
    ).length;
  }

  // (v7.1.0) Optional: backs migrateInstances() when a caller omits instanceUuids.
  // Ascending by uuid, strictly after afterUuid when given, at most limit.
  // (v7.2.0) states/excludeStates are hints -- honoring them is optional, but easy
  // enough here that there's no reason not to.
  async findInstanceUuids(options: {
    workflowName: string;
    definitionVersion: number;
    limit: number;
    afterUuid?: string;
    states?: readonly string[];
    excludeStates?: readonly string[];
  }): Promise<string[]> {
    return [...this.instances.values()]
      .filter(
        (inst) =>
          inst.workflowName === options.workflowName &&
          inst.definitionVersion === options.definitionVersion &&
          (options.afterUuid === undefined || inst.uuid > options.afterUuid) &&
          (options.states === undefined || options.states.includes(inst.currentState)) &&
          (options.excludeStates === undefined ||
            !options.excludeStates.includes(inst.currentState)),
      )
      .map((inst) => inst.uuid)
      .sort()
      .slice(0, options.limit);
  }
}
```

**Important**: Use `structuredClone()` in all methods to prevent shared references between test code and store.

### InMemoryHistoryStore

```ts
import { randomUUID } from 'node:crypto';
import type { WorkflowHistoryStore, WorkflowHistoryRecord } from '@duraflows/core';

class InMemoryHistoryStore implements WorkflowHistoryStore {
  private readonly records: Array<WorkflowHistoryRecord & { uuid: string }> = [];

  async append(entry: WorkflowHistoryRecord): Promise<string> {
    const uuid = randomUUID();
    this.records.push({ ...entry, uuid });
    return uuid;
  }

  async findByInstanceUuid(
    workflowInstanceUuid: string,
    options?: { limit?: number; offset?: number },
  ): Promise<WorkflowHistoryRecord[]> {
    const matching = this.records.filter((r) => r.workflowInstanceUuid === workflowInstanceUuid);
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? matching.length;
    return matching.slice(offset, offset + limit);
  }
}
```

### InMemoryTransactionRunner

```ts
import type { WorkflowTransactionRunner } from '@duraflows/core';

class InMemoryTransactionRunner implements WorkflowTransactionRunner {
  async runInTransaction<T>(callback: () => Promise<T>): Promise<T> {
    return callback(); // simple pass-through
  }
}
```

### InMemoryDefinitionStore (v5.0.0)

Only needed when a test exercises definition versioning itself (the version-bump guard, `initialize()`, **(v7.0.0)** pinning to an older version, `listDefinitionVersions()`, or the startup executability check) — most workflow tests can omit `definitionStore` entirely and versioning stays inert (every instance executes the latest registered definition). `ensure()` must be insert-if-absent: a second call for the same `(workflowName, version)` returns the original row untouched, which is what lets the bump guard detect a content-hash mismatch.

```ts
import type {
  WorkflowDefinitionStore,
  StoredWorkflowDefinition,
  WorkflowDefinition,
} from '@duraflows/core';

class InMemoryDefinitionStore implements WorkflowDefinitionStore {
  private readonly rows = new Map<string, StoredWorkflowDefinition>();

  async ensure(record: {
    workflowName: string;
    version: number;
    contentHash: string;
    definitionJson: WorkflowDefinition;
  }): Promise<StoredWorkflowDefinition> {
    const key = `${record.workflowName}@${record.version}`;
    const existing = this.rows.get(key);
    if (existing) return structuredClone(existing); // never overwrite

    const stored: StoredWorkflowDefinition = { ...record, registeredAt: new Date() };
    this.rows.set(key, stored);
    return structuredClone(stored);
  }

  async findByNameAndVersion(
    workflowName: string,
    version: number,
  ): Promise<StoredWorkflowDefinition | null> {
    const row = this.rows.get(`${workflowName}@${version}`);
    return row ? structuredClone(row) : null;
  }

  // (v7.0.0) Required: every stored snapshot of workflowName, ordered by version ascending.
  async listVersions(workflowName: string): Promise<StoredWorkflowDefinition[]> {
    return [...this.rows.values()]
      .filter((row) => row.workflowName === workflowName)
      .sort((a, b) => a.version - b.version)
      .map((row) => structuredClone(row));
  }
}
```

---

## Clock Injection

Always inject a fixed clock for deterministic tests.

### Fixed Clock

```ts
import type { WorkflowClock } from '@duraflows/core';

const fixedDate = new Date('2025-06-15T12:00:00.000Z');
const clock: WorkflowClock = { now: () => fixedDate };
```

### Advanceable Clock

```ts
let currentTime = new Date('2025-06-15T12:00:00.000Z');
const clock: WorkflowClock = { now: () => currentTime };

// Later in tests:
currentTime = new Date('2025-06-16T12:00:00.000Z'); // advance 24 hours
```

---

## Runtime Setup for Tests

```ts
import {
  WorkflowRuntime,
  InMemoryDefinitionRegistry,
  InMemoryCommandRegistry,
  WorkflowValidator,
  WorkflowCompiler,
} from '@duraflows/core';

let runtime: WorkflowRuntime;
let instanceStore: InMemoryInstanceStore;
let historyStore: InMemoryHistoryStore;
let commandRegistry: InMemoryCommandRegistry;

beforeEach(() => {
  instanceStore = new InMemoryInstanceStore();
  historyStore = new InMemoryHistoryStore();

  const definitionRegistry = new InMemoryDefinitionRegistry({
    validator: new WorkflowValidator(),
    compiler: new WorkflowCompiler(),
  });
  definitionRegistry.register(myWorkflowDefinition);

  commandRegistry = new InMemoryCommandRegistry();
  // Register commands (see Command Mocking section)

  runtime = new WorkflowRuntime({
    definitionRegistry,
    commandRegistry,
    instanceStore,
    historyStore,
    transactionRunner: new InMemoryTransactionRunner(),
    clock: { now: () => new Date('2025-06-15T12:00:00.000Z') },
    // v1.1.0: only required if any registered definition uses an event guard.
    // Pass an `InMemoryGuardRegistry` (or any `WorkflowGuardRegistry`) here.
    // guardRegistry,
    // (v5.0.0) optional: pass an InMemoryDefinitionStore to exercise definition-version
    // syncing and the version-bump guard. Omit it and versioning stays inert —
    // instances/history still get `definitionVersion` stamped either way.
    // definitionStore,
  });
});
```

---

## Command Mocking

### Helper Functions

```ts
import type { WorkflowCommand, CommandResult } from '@duraflows/core';

function successCommand(overrides: Partial<CommandResult> = {}): WorkflowCommand {
  return {
    execute: async () => ({ ok: true, ...overrides }),
  };
}

function failureCommand(overrides: Partial<CommandResult> = {}): WorkflowCommand {
  return {
    execute: async () => ({
      ok: false,
      code: 'FAIL',
      message: 'command failed',
      ...overrides,
    }),
  };
}
```

### Context-Mutating Commands

```ts
const enrichCommand: WorkflowCommand = {
  execute: async (_subject, ctx) => {
    ctx.context.enriched = true;
    ctx.context.enrichedAt = ctx.now.toISOString();
    return { ok: true, code: 'ENRICHED' };
  },
};
```

### Best-Effort Commands (v1.0.0)

```ts
function bestEffortFailureCommand(): WorkflowCommand {
  return {
    bestEffort: true,
    execute: async () => ({ ok: false, code: 'PROVIDER_DOWN' }),
  };
}

function bestEffortThrowCommand(): WorkflowCommand {
  return {
    bestEffort: true,
    execute: async () => {
      throw new Error('flaky vendor');
    },
  };
}
```

### Commands Reading commandMetadata (v1.0.0)

```ts
const notifyCommand: WorkflowCommand = {
  execute: async (_subject, ctx) => {
    const channel = ctx.commandMetadata.channel as string;
    const template = ctx.commandMetadata.template as string;
    return {
      ok: true,
      code: 'NOTIFIED',
      metadata: { channel, template, transitionUuid: ctx.transitionUuid },
    };
  },
};
```

### Mock Registry Factory

```ts
function makeRegistry(commands: Record<string, WorkflowCommand>): WorkflowCommandRegistry {
  return {
    get(name: string) {
      const cmd = commands[name];
      if (!cmd) throw new Error(`Command "${name}" not found`);
      return cmd;
    },
    has(name: string) {
      return name in commands;
    },
  };
}
```

### Mock Guards (v1.1.0)

A `WorkflowGuard` is a read-only predicate. Helpers parallel to the command helpers:

```ts
import type { WorkflowGuard } from '@duraflows/core';

function passingGuard(name = 'pass'): WorkflowGuard {
  return { name, evaluate: () => true };
}

function rejectingGuard(name = 'reject'): WorkflowGuard {
  return { name, evaluate: () => false };
}

// Read commandMetadata to drive the predicate from the workflow definition
function metadataGuard(name = 'minTier'): WorkflowGuard {
  return {
    name,
    evaluate: (subject: { tier: string }, ctx) => {
      const required = ctx.commandMetadata.minTier as string;
      return tierAtLeast(subject.tier, required);
    },
  };
}
```

For test isolation, register guards into an `InMemoryGuardRegistry`:

```ts
import { InMemoryGuardRegistry } from '@duraflows/core';

const guardRegistry = new InMemoryGuardRegistry();
guardRegistry.register('isVerified', passingGuard('isVerified'));
```

The guard's `name` property is informational — the runtime resolves the registry by `eventDef.guard.name` (the **ref name** in the definition) and reports that ref name in `result.rejectedBy`. Tests asserting on `rejectedBy` should match the ref name, not the implementation's `name`.

### Registration

```ts
commandRegistry.register('validateOrder', successCommand());
commandRegistry.register('chargePayment', failureCommand({ code: 'INSUFFICIENT_FUNDS' }));
commandRegistry.register('enrichData', enrichCommand);
```

---

## Testing Patterns

### Full Lifecycle Test

```ts
it('completes a workflow from creation to terminal state', async () => {
  const instance = await runtime.createInstance({
    workflowName: 'order',
    metadata: { orderId: 'ORD-001' },
  });
  expect(instance.currentState).toBe('new');

  const result = await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'PaymentReceived',
    subject: { amount: 100 },
    triggerMetadata: { source: 'test' },
  });

  expect(result.outcome).toBe('success');
  expect(result.fromState).toBe('new');
  expect(result.toState).toBe('exportable');
});
```

### Testing with WorkflowHandle

```ts
it('uses handle for sequential operations', async () => {
  const instance = await runtime.createInstance({ workflowName: 'order' });
  const handle = runtime.getHandle(instance.uuid);

  await handle.triggerEvent('PaymentReceived');

  const current = await handle.getInstance();
  expect(current?.currentState).toBe('exportable');

  const events = await handle.getAvailableEvents();
  expect(events.map((e) => e.eventName)).toContain('Export');
});
```

### Testing Command Failures with errorState

```ts
it('transitions to errorState when command fails', async () => {
  commandRegistry.register('chargePayment', failureCommand({ code: 'DECLINED' }));

  const result = await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'ChargePayment',
  });

  expect(result.outcome).toBe('failure');
  expect(result.toState).toBe('payment_failed');
});
```

### Testing bestEffort Commands (v1.0.0)

A `bestEffort: true` command's failure must NOT taint `outcome` or stop the chain. Pin this behavior:

```ts
it('bestEffort returned ok:false does not taint outcome', async () => {
  commandRegistry.register('notify', bestEffortFailureCommand());
  commandRegistry.register('settle', successCommand({ code: 'SETTLED' }));
  // Workflow event runs commands in order: [notify (bestEffort), settle]

  const result = await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'Finalize',
  });

  expect(result.outcome).toBe('success'); // bestEffort failure ignored
  expect(result.toState).toBe('finalized');
  expect(result.commandResults[0].ok).toBe(false); // notify failure recorded
  expect(result.commandResults[1].ok).toBe(true); // settle still ran
});

it('bestEffort thrown error is captured as BEST_EFFORT_THROWN', async () => {
  commandRegistry.register('notify', bestEffortThrowCommand());

  const result = await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'Finalize',
  });

  expect(result.outcome).toBe('success');
  const notifyResult = result.commandResults[0];
  expect(notifyResult.ok).toBe(false);
  expect(notifyResult.code).toBe('BEST_EFFORT_THROWN');
  // The error field is a serializable shape — safe for JSON persistence
  expect(notifyResult.error).toMatchObject({
    name: 'Error',
    message: 'flaky vendor',
  });
});
```

### Testing Command Failures without errorState

```ts
import { CommandFailureError } from '@duraflows/core';

it('throws CommandFailureError when no errorState defined', async () => {
  commandRegistry.register('riskyAction', failureCommand());

  await expect(
    runtime.triggerEvent({
      workflowInstanceUuid: instance.uuid,
      eventName: 'DoRiskyThing',
    }),
  ).rejects.toThrow(CommandFailureError);
});
```

### Testing Invalid Events

```ts
import { InvalidEventError } from '@duraflows/core';

it('throws InvalidEventError for unavailable event', async () => {
  // Instance is in "new" state, "Ship" is not available there
  await expect(
    runtime.triggerEvent({
      workflowInstanceUuid: instance.uuid,
      eventName: 'Ship',
    }),
  ).rejects.toThrow(InvalidEventError);
});
```

### Testing Context Mutations

```ts
it('commands can write to context', async () => {
  commandRegistry.register('enrich', {
    execute: async (_subject, ctx) => {
      ctx.context.processed = true;
      ctx.context.processedAt = ctx.now.toISOString();
      return { ok: true };
    },
  });

  await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'Process',
  });

  const updated = await instanceStore.findByUuid(instance.uuid);
  expect(updated?.context.processed).toBe(true);
  expect(updated?.context.processedAt).toBe('2025-06-15T12:00:00.000Z');
});
```

### Testing Context Merge Order

```ts
it('state context wins over command writes for same key', async () => {
  // Command writes status = "processing"
  commandRegistry.register('process', {
    execute: async (_subject, ctx) => {
      ctx.context.status = 'processing';
      return { ok: true };
    },
  });

  // But target state defines status: "completed"
  // State context merges on top -> final value is "completed"
  await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'Process',
  });

  const updated = await instanceStore.findByUuid(instance.uuid);
  expect(updated?.context.status).toBe('completed');
});
```

### Testing Metadata Immutability

```ts
it('metadata is frozen during command execution', async () => {
  commandRegistry.register('check', {
    execute: async (_subject, ctx) => {
      expect(Object.isFrozen(ctx.metadata)).toBe(true);
      expect(() => {
        (ctx.metadata as Record<string, unknown>).injected = 'value';
      }).toThrow();
      return { ok: true };
    },
  });

  await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'Check',
  });
});
```

---

## Testing Timeouts

Use an advanceable clock to simulate time passing. The runtime sets `expiresAt` automatically when an instance enters a state with a timeout event, using the injected clock. Advance the clock past that point, then call `processExpiredWorkflows()`.

### Advanceable Clock Pattern (Recommended)

```ts
it('processes expired workflows after timeout elapses', async () => {
  // 1. Set up runtime with advanceable clock
  let currentTime = new Date('2025-06-15T12:00:00.000Z');
  const clock = { now: () => currentTime };
  const runtime = new WorkflowRuntime({
    definitionRegistry,
    commandRegistry,
    instanceStore,
    historyStore,
    transactionRunner: new InMemoryTransactionRunner(),
    clock,
    // definitionStore, // (v5.0.0) optional -- omit to leave definition versioning inert
  });

  // 2. Create instance — enters a state with a 2-hour timeout
  const instance = await runtime.createInstance({ workflowName: 'order' });
  // Runtime automatically sets expiresAt = clock.now() + 2 hours

  // 3. Advance clock past the timeout
  currentTime = new Date('2025-06-15T14:01:00.000Z'); // 2h 1m later

  // 4. Process expired workflows — clock.now() is used for the comparison
  const result = await runtime.processExpiredWorkflows();
  expect(result.processed).toBe(1);
  expect(result.failed).toHaveLength(0);

  // 5. Verify state transition
  const updated = await instanceStore.findByUuid(instance.uuid);
  expect(updated?.currentState).toBe('escalated'); // timeout target state
});
```

### Testing Timeout Retries and Parking (v6.0.0)

When a timeout's processing fails (a command throws, an `onEnter` chain errors), its transaction rolls back and the runtime records the failure on the instance: `timeoutRetry.attempts` increments, `retryAt` is scheduled with exponential backoff, and after `maxAttempts` failures the instance is parked (`parkedAt` set) and skipped by later sweeps. Pass small `timeoutRetry` options so a test reaches parking quickly:

```ts
it('parks an instance whose timeout keeps failing, then re-arms it', async () => {
  const runtime = new WorkflowRuntime({
    definitionRegistry,
    commandRegistry, // the timeout event's command throws
    instanceStore,
    historyStore,
    transactionRunner: new InMemoryTransactionRunner(),
    clock,
    timeoutRetry: { initialDelayMs: 60_000, maxDelayMs: 60_000, maxAttempts: 2 },
  });
  const instance = await runtime.createInstance({ workflowName: 'order' });
  currentTime = new Date(currentTime.getTime() + 3 * 60 * 60_000); // past the deadline

  const first = await runtime.processExpiredWorkflows();
  expect(first.failed).toEqual([expect.objectContaining({ uuid: instance.uuid, attempts: 1 })]);
  expect(first.failed[0]!.retryAt).toEqual(new Date(currentTime.getTime() + 60_000));

  currentTime = new Date(currentTime.getTime() + 60_001); // past the retry
  const second = await runtime.processExpiredWorkflows();
  expect(second.parked.map((p) => p.uuid)).toEqual([instance.uuid]);
  expect((await runtime.findParkedTimeouts()).map((i) => i.uuid)).toEqual([instance.uuid]);

  const rearmed = await runtime.rearmTimeout(instance.uuid); // clears timeoutRetry
  expect(rearmed.timeoutRetry).toBeNull();
});
```

Failed attempts write no history rows; the failure lives only in `instance.timeoutRetry`.

### Verifying Timeout Trigger Metadata

```ts
it('timeout events have source: timeout in triggerMetadata', async () => {
  // ... setup and process expired ...

  const history = await historyStore.findByInstanceUuid(instance.uuid);
  const timeoutRecord = history.find((h) => h.eventName === 'AutoClose');
  expect(timeoutRecord?.triggerMetadata?.source).toBe('timeout');
});
```

---

## Testing onEnter Chains

### Single onEnter Hop

```ts
it('auto-transitions via onEnter', async () => {
  // Triggering "Submit" transitions to "validating" which has onEnter -> "validated"
  const result = await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'Submit',
  });

  // Returns the FINAL state, not the intermediate
  expect(result.toState).toBe('validated');
});
```

### Verifying onEnter History Records

```ts
it('records onEnter hops in history', async () => {
  await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'Submit',
  });

  const history = await historyStore.findByInstanceUuid(instance.uuid);
  expect(history).toHaveLength(2);

  // First record: the triggered event
  expect(history[0].eventName).toBe('Submit');
  expect(history[0].toState).toBe('validating');

  // Second record: the onEnter auto-transition
  expect(history[1].eventName).toBe('onEnter');
  expect(history[1].toState).toBe('validated');
  expect(history[1].triggerMetadata?.source).toBe('onEnter');
});
```

### Asserting OnEnter Chain outcome (v1.0.0)

`OnEnterChainResult.outcome` aggregates across hops: it is `"failure"` if any hop routed to `errorState`, otherwise `"success"`. Prefer asserting on `outcome` over inspecting the last hop or last command result. The aggregate is also surfaced on the `WorkflowExecutionResult.outcome` returned from `triggerEvent`:

```ts
it('aggregates outcome across event + onEnter chain', async () => {
  // Event succeeds, but onEnter hop routes to errorState — outcome must be "failure"
  const result = await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'Submit',
  });
  expect(result.outcome).toBe('failure');
  expect(result.toState).toBe('validation_failed');
});
```

### Testing onEnter Depth Limit

```ts
import { OnEnterDepthExceededError } from '@duraflows/core';

it('throws OnEnterDepthExceededError when chain is too deep', async () => {
  const limitedRuntime = new WorkflowRuntime({
    // ... same setup but:
    maxOnEnterDepth: 2,
  });

  // Workflow with 3+ onEnter hops will exceed limit
  await expect(
    limitedRuntime.triggerEvent({
      workflowInstanceUuid: instance.uuid,
      eventName: 'Start',
    }),
  ).rejects.toThrow(OnEnterDepthExceededError);
});
```

---

## Testing Observers (v1.0.0)

Observers fire **post-commit, at-most-once, sequentially, error-contained**. Test them with a recording-observer fixture that captures every `StateEnterEvent`.

### Recording Observer

```ts
import type { WorkflowObserver, StateEnterEvent } from '@duraflows/core';

function recordingObserver(name = 'test'): WorkflowObserver & { events: StateEnterEvent[] } {
  const events: StateEnterEvent[] = [];
  return {
    name,
    events,
    onEnter: (event) => {
      events.push(event);
    },
  };
}
```

Pass it via `WorkflowRuntimeOptions.observers`:

```ts
const observer = recordingObserver();
runtime = new WorkflowRuntime({
  /* ... */
  observers: [observer],
});
```

### Observer Fires on Every State Entry

```ts
it('fires observer on createInstance and triggerEvent', async () => {
  const observer = recordingObserver();
  // ... wire observer into runtime ...

  const instance = await runtime.createInstance({ workflowName: 'order' });
  await runtime.triggerEvent({ workflowInstanceUuid: instance.uuid, eventName: 'Submit' });

  expect(observer.events).toHaveLength(2);
  expect(observer.events[0]).toMatchObject({
    fromState: null, // initial entry
    toState: 'new',
    triggerEvent: null,
  });
  expect(observer.events[1]).toMatchObject({
    fromState: 'new',
    toState: 'submitted',
    triggerEvent: 'Submit',
  });
});
```

### Observer transitionUuid Matches Command Context

This is the v1.0.0 correlation guarantee: the `transitionUuid` an observer sees on `event.transitionUuid` is the same UUID the commands that ran on entry to that state saw on `ctx.transitionUuid`.

```ts
it('transitionUuid correlates command context with observer event', async () => {
  let commandTransitionUuid: string | undefined;
  commandRegistry.register('recordUuid', {
    execute: async (_subject, ctx) => {
      commandTransitionUuid = ctx.transitionUuid;
      return { ok: true };
    },
  });

  const observer = recordingObserver();
  // ... wire observer into runtime ...

  await runtime.triggerEvent({ workflowInstanceUuid: instance.uuid, eventName: 'Submit' });

  const matchingEvent = observer.events.find((e) => e.toState === 'submitted');
  expect(matchingEvent?.transitionUuid).toBe(commandTransitionUuid);
});
```

### Observer Errors Don't Affect the Workflow

```ts
import type { ObserverErrorHandler } from '@duraflows/core';

it('observer throw is contained and routed to onObserverError', async () => {
  const errors: Array<{ name: string; message: string }> = [];
  const onObserverError: ObserverErrorHandler = (error, observer) => {
    errors.push({
      name: observer.name,
      message: error instanceof Error ? error.message : String(error),
    });
  };

  const throwingObserver: WorkflowObserver = {
    name: 'throws',
    onEnter: () => {
      throw new Error('boom');
    },
  };

  runtime = new WorkflowRuntime({
    /* ... */
    observers: [throwingObserver],
    onObserverError,
  });

  // Workflow still completes successfully
  const result = await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'Submit',
  });
  expect(result.outcome).toBe('success');

  // Observer error was captured, not propagated
  expect(errors).toEqual([{ name: 'throws', message: 'boom' }]);
});
```

### Observers and Command-Only Events

A command-only event (no `targetState`) DOES fire the observer — as a self-transition with `fromState === toState`. Test for this if your observer behavior depends on it:

```ts
it('command-only events fire observer with fromState === toState', async () => {
  // Workflow has a `note_added` event in `pending` with no targetState
  await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'note_added',
    subject: { note: 'test' },
  });

  const last = observer.events[observer.events.length - 1];
  expect(last.fromState).toBe('pending');
  expect(last.toState).toBe('pending');
  expect(last.triggerEvent).toBe('note_added');
});
```

---

## Testing Guards (v1.1.0)

A guard is a read-only predicate that runs **before** any commands. If it returns `false`, the event short-circuits with `outcome: "guard-rejected"`, no commands run, no state change. The patterns below cover the contract: pass-through, rejection short-circuit, history row, the `errorState` boundary, purity, and ref-name-vs-implementation-name divergence — plus timeout interaction and bootstrap validation.

### 1. Pass-through: guard returns true, commands run, state changes

```ts
it('passes through when guard returns true', async () => {
  guardRegistry.register('isVerified', passingGuard('isVerified'));
  commandRegistry.register('createOrder', successCommand({ code: 'CREATED' }));

  const result = await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'Submit', // event has guard: { name: "isVerified" }
  });

  expect(result.outcome).toBe('success');
  expect(result.toState).toBe('submitted');
  expect(result.rejectedBy).toBeUndefined();
  expect(result.commandResults).toHaveLength(1);
});
```

### 2. Rejection short-circuit: no commands, no state change, rejectedBy set

```ts
it('short-circuits when guard returns false', async () => {
  guardRegistry.register('isVerified', rejectingGuard('isVerified'));
  // Mark createOrder so we can assert it never ran
  let executed = false;
  commandRegistry.register('createOrder', {
    execute: async () => {
      executed = true;
      return { ok: true };
    },
  });

  const result = await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'Submit',
  });

  expect(result.outcome).toBe('guard-rejected');
  expect(result.fromState).toBe('draft');
  expect(result.toState).toBe('draft'); // unchanged
  expect(result.rejectedBy).toBe('isVerified'); // declared eventDef.guard.name
  expect(result.commandResults).toEqual([]);
  expect(executed).toBe(false);
});
```

### 3. History row records the rejection

```ts
it('appends a history row with outcome guard-rejected', async () => {
  guardRegistry.register('isVerified', rejectingGuard());

  await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'Submit',
  });

  const history = await historyStore.findByInstanceUuid(instance.uuid);
  // findByInstanceUuid is contracted to return newest-first (created_at DESC),
  // so the most recent row is at index 0.
  const latest = history[0];
  expect(latest).toMatchObject({
    eventName: 'Submit',
    fromState: 'draft',
    toState: 'draft',
    outcome: 'guard-rejected',
    rejectedBy: 'isVerified', // ref name from the definition
    commandResultsJson: [], // WorkflowHistoryRecord field name is commandResultsJson
  });
});
```

### 4. errorState does NOT catch guard rejections

This is the boundary that distinguishes a guard from a routing `errorState`. Even when the event has both, a guard rejection bypasses `errorState`:

```ts
it('guard rejection is not routed to errorState', async () => {
  // Event has guard: { name: "isVerified" }, errorState: "rejected"
  guardRegistry.register('isVerified', rejectingGuard());

  const result = await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'Submit',
  });

  expect(result.outcome).toBe('guard-rejected');
  expect(result.toState).not.toBe('rejected'); // stays in current state
});
```

### 5. Guard purity: ctx.context is deep-frozen

The runtime hands the guard a deep-cloned, deep-frozen view of `ctx.context`. Mutations throw under strict mode rather than silently leaking. Pin this so a future refactor can't break the contract:

```ts
it('guard cannot mutate ctx.context', async () => {
  let mutationError: unknown;
  guardRegistry.register('frozenCheck', {
    name: 'frozenCheck',
    evaluate: (_subject, ctx) => {
      try {
        (ctx.context as Record<string, unknown>).injected = 'leak';
      } catch (err) {
        mutationError = err;
      }
      return true; // pass through so we can inspect mutationError
    },
  });

  await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'CheckPurity',
  });

  expect(mutationError).toBeInstanceOf(TypeError); // strict-mode write to frozen object
  const updated = await instanceStore.findByUuid(instance.uuid);
  expect(updated?.context.injected).toBeUndefined();
});
```

### 6. Guard ref-name vs implementation-name divergence

Custom registries can alias — the registered guard's `.name` and the `eventDef.guard.name` ref can diverge. The runtime always reports the **ref name**:

```ts
it('rejectedBy reports the ref name, not the implementation name', async () => {
  // Definition: events.Submit.guard = { name: "isCustomerVerified" }
  guardRegistry.register('isCustomerVerified', {
    name: 'internal-guard-impl-v2', // unrelated
    evaluate: () => false,
  });

  const result = await runtime.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'Submit',
  });

  expect(result.rejectedBy).toBe('isCustomerVerified'); // ref name wins
});
```

### Timeout-Driven Guard Rejection

When a timeout-triggered event has a guard that rejects, the runtime additionally clears `expiresAt` so the next sweep won't re-pick the same instance, and counts the rejection toward `result.rejected` (not `processed`):

```ts
it('timeout sweep counts rejected separately from processed', async () => {
  guardRegistry.register('readyToAutoProgress', rejectingGuard());

  // ... create instance, advance clock past timeout deadline ...

  const result = await runtime.processExpiredWorkflows();
  expect(result.processed).toBe(0);
  expect(result.rejected).toBe(1); // v1.1.0
  expect(result.failed).toEqual([]);

  const updated = await instanceStore.findByUuid(instance.uuid);
  expect(updated?.expiresAt).toBeNull(); // cleared so next sweep skips this row
  expect(updated?.currentState).toBe(/* unchanged */);
});
```

### Bootstrap Validation: knownGuardNames

When using the array-based `guards` option (or registering into `InMemoryGuardRegistry` and passing the resulting names), supply `knownGuardNames` to the validator so unresolved `eventDef.guard.name` refs fail at registration. With a custom registry, validation skips that check (the registry can't be enumerated) and unresolved refs surface at first use as `WorkflowError`:

```ts
import { WorkflowDefinitionError, WorkflowError } from '@duraflows/core';

it('validator rejects unknown guard refs when knownGuardNames is provided', () => {
  const registry = new InMemoryDefinitionRegistry({
    validator: new WorkflowValidator({
      knownGuardNames: new Set(['isVerified']),
    }),
    compiler: new WorkflowCompiler(),
  });

  expect(() => registry.register(workflowReferencingMissingGuard)).toThrow(WorkflowDefinitionError);
});

it('custom registry: unresolved guard surfaces at first use', async () => {
  // No knownGuardNames passed — registration succeeds
  // Empty guard registry (no "isVerified" registered)
  await expect(
    runtime.triggerEvent({
      workflowInstanceUuid: instance.uuid,
      eventName: 'Submit',
    }),
  ).rejects.toThrow(WorkflowError);
});
```

---

## Testing Definition Versions (v5.0.0)

### 1. Version-bump guard: `initialize()` throws on a content-hash mismatch

`WorkflowRuntime.initialize()` snapshots every registered definition into `definitionStore` and compares content hashes against what's already stored for that `(workflowName, version)`. Re-registering a known version with different content is exactly the bug this guard exists to catch:

```ts
import {
  WorkflowDefinitionError,
  InMemoryDefinitionRegistry,
  InMemoryCommandRegistry,
  WorkflowRuntime,
  WorkflowValidator,
  WorkflowCompiler,
} from '@duraflows/core';
import type { WorkflowDefinition } from '@duraflows/core';

it('throws WorkflowDefinitionError when content changed without a version bump', async () => {
  const definitionStore = new InMemoryDefinitionStore();
  const v2: WorkflowDefinition = {
    name: 'order',
    version: 2,
    initialState: 'new',
    states: { new: { events: { Submit: { targetState: 'submitted' } } }, submitted: {} },
  };

  const makeRuntime = (definition: WorkflowDefinition) => {
    const definitionRegistry = new InMemoryDefinitionRegistry({
      validator: new WorkflowValidator(),
      compiler: new WorkflowCompiler(),
    });
    definitionRegistry.register(definition);
    return new WorkflowRuntime({
      definitionRegistry,
      commandRegistry: new InMemoryCommandRegistry(),
      instanceStore,
      historyStore,
      transactionRunner: new InMemoryTransactionRunner(),
      definitionStore,
      clock,
    });
  };

  await makeRuntime(v2).initialize(); // first sync: snapshots v2 as-is

  // Same version, different content -- the drift the guard is meant to catch.
  const drifted = structuredClone(v2);
  drifted.states.submitted = { context: { closed: true } };

  await expect(makeRuntime(drifted).initialize()).rejects.toThrow(WorkflowDefinitionError);
});
```

Notes for this pattern:

- Bumping `version` on the drifted copy instead makes `initialize()` succeed — assert that too if you want to pin both sides of the contract.
- `initialize()` is idempotent: concurrent and repeated calls against the same runtime share one sync (`await Promise.all([runtime.initialize(), runtime.initialize()])` triggers only one `ensure()` per definition). A **failed** sync is not cached, so the next call retries and fails the same way until the content is fixed.
- It also runs lazily on the first `createInstance`/`triggerEvent`/`processExpiredWorkflows` call, so the same `WorkflowDefinitionError` can surface from one of those instead of an explicit `initialize()` call — test whichever entry point your production code actually relies on.
- Without a `definitionStore`, `initialize()` always resolves — the guard is inert. Don't expect a rejection in a test double setup that omits it.

### 2. Definition-store conformance

If you write a custom `WorkflowDefinitionStore` (see the duraflows-persistence-adapter skill), verify it with the shared suite instead of hand-rolling `ensure`/`findByNameAndVersion` tests:

```ts
import { describe } from 'vitest';
import { runDefinitionStoreConformance } from '@duraflows/core/testing';
import { MyDefinitionStore } from '../src/my-definition-store.js';

describe('MyDefinitionStore (conformance)', () => {
  runDefinitionStoreConformance('my-adapter', {
    setup: async () => ({
      store: new MyDefinitionStore(db),
      teardown: async () => {
        await db.destroy();
      },
    }),
  });
});
```

It verifies: `ensure()` inserts a new snapshot and returns it; `ensure()` returns the pre-existing row unchanged (never the caller's new content) when `(workflowName, version)` already exists; `findByNameAndVersion()` round-trips a structurally equal definition and returns `null` for unknown pairs; different versions of the same workflow are stored as independent rows; and **(v7.0.0)** `listVersions()` returns only the named workflow's snapshots ordered by `version` ascending. `@duraflows/pg` and `@duraflows/kysely` both run this in CI.

### 3. Pinned execution across a deploy (v7.0.0)

A definition can't hold two versions at once in one `InMemoryDefinitionRegistry`, so simulate a deploy with two runtimes sharing the same `instanceStore` and `definitionStore` -- the same `makeRuntime` helper from pattern 1 above:

```ts
it('a pinned instance keeps executing the version it was created on', async () => {
  const v1: WorkflowDefinition = {
    name: 'order',
    version: 1,
    initialState: 'new',
    states: { new: { events: { Submit: { targetState: 'submitted' } } }, submitted: {} },
  };
  // v2 changes Submit's target and drops "submitted" entirely.
  const v2: WorkflowDefinition = {
    name: 'order',
    version: 2,
    initialState: 'new',
    states: { new: { events: { Submit: { targetState: 'approved' } } }, approved: {} },
  };

  const runtimeV1 = makeRuntime(v1); // registers v1, shares instanceStore/definitionStore
  const instance = await runtimeV1.createInstance({ workflowName: 'order' });
  expect(instance.definitionVersion).toBe(1);

  const runtimeV2 = makeRuntime(v2); // simulates the next deploy
  await runtimeV2.initialize(); // snapshots v2 into the shared definitionStore

  // The v1 instance still follows v1's rules, even resolved through runtimeV2.
  const result = await runtimeV2.triggerEvent({
    workflowInstanceUuid: instance.uuid,
    eventName: 'Submit',
  });
  expect(result.toState).toBe('submitted'); // not "approved"

  // A brand-new instance always starts on the latest (v2) version.
  const fresh = await runtimeV2.createInstance({ workflowName: 'order' });
  expect(fresh.definitionVersion).toBe(2);
});
```

Notes for this pattern:

- Without a `definitionStore`, this doesn't apply -- every instance resolves the latest registered definition regardless of what it was created under, and a `console.warn` fires once per runtime the first time a pinned definition is resolved.
- To test `versionPolicy: "latest"` instead, register `v2` with `versionPolicy: "latest"` and drop a state the instance is sitting in (rather than renaming a target); assert `runtimeV2.triggerEvent(...)` rejects with `IncompatibleDefinitionError` (imported from `@duraflows/core`). A compatible instance (whose current state the new definition still has) resolves and adopts v2 normally.
- `runtime.listDefinitionVersions("order")` after the above returns `[{ version: 1, activeInstances: 0, ... }, { version: 2, activeInstances: 1, ... }]`. The v1 instance rests in `submitted`, which v1 defines as `submitted: {}` -- no events -- so `terminalStates()` excludes it (a state with no events is terminal even if it has an `onEnter`, which only runs on entry) from the count; the fresh v2 instance sits in `new`, which still has an event, so it counts as active.

### 4. Testing migrateInstances (v7.1.0)

Reuse the two-runtime-sharing-one-store setup from pattern 3: create instances under `runtimeV1`, migrate them through `runtimeV2`, then assert on `result` and on the `$migrated` history row -- find it by **`eventName`**, not by index, since history ordering differs by store (in-memory oldest-first; pg/Kysely newest-first).

```ts
it('moves a pinned instance onto the target version and records $migrated', async () => {
  // Same v1/v2 as pattern 3 above.
  const v1: WorkflowDefinition = {
    name: 'order',
    version: 1,
    initialState: 'new',
    states: { new: { events: { Submit: { targetState: 'submitted' } } }, submitted: {} },
  };
  const v2: WorkflowDefinition = {
    name: 'order',
    version: 2,
    initialState: 'new',
    states: { new: { events: { Submit: { targetState: 'approved' } } }, approved: {} },
  };

  const runtimeV1 = makeRuntime(v1);
  const instance = await runtimeV1.createInstance({ workflowName: 'order' });
  await runtimeV1.triggerEvent({ workflowInstanceUuid: instance.uuid, eventName: 'Submit' }); // now in "submitted"

  const runtimeV2 = makeRuntime(v2); // v2 renamed "submitted" away; map it to "approved"
  await runtimeV2.initialize();

  // Dry run first -- writes nothing, fires no observers.
  const preview = await runtimeV2.migrateInstances({
    workflowName: 'order',
    fromVersion: 1,
    toVersion: 2,
    stateMapping: { submitted: 'approved' },
    dryRun: true,
  });
  expect(preview).toEqual({
    dryRun: true,
    migrated: [{ uuid: instance.uuid, fromState: 'submitted', toState: 'approved' }],
    skipped: [],
    failed: [],
    nextCursor: null, // (v7.2.0) null: every candidate was examined
    warnings: [], // (v7.2.0) toVersion's commands/guards are all registered here
  });
  expect((await runtimeV2.getInstance(instance.uuid))!.definitionVersion).toBe(1); // untouched

  const result = await runtimeV2.migrateInstances({
    workflowName: 'order',
    fromVersion: 1,
    toVersion: 2,
    stateMapping: { submitted: 'approved' },
  });
  expect(result.migrated).toEqual([
    { uuid: instance.uuid, fromState: 'submitted', toState: 'approved' },
  ]);

  const migrated = (await runtimeV2.getInstance(instance.uuid))!;
  expect(migrated.currentState).toBe('approved');
  expect(migrated.definitionVersion).toBe(2);
  expect(migrated.timeoutRetry).toBeNull();

  // Found by eventName, not index -- history order isn't the same across stores.
  const row = (await runtimeV2.getHistory(instance.uuid)).find((h) => h.eventName === '$migrated');
  expect(row).toMatchObject({
    fromState: 'submitted',
    toState: 'approved',
    outcome: 'success',
    commandResultsJson: [],
    definitionVersion: 2,
    triggerMetadata: { source: 'migration', fromVersion: 1, toVersion: 2 },
  });
});
```

Notes for this pattern:

- Migration runs no commands, guards or `onEnter`, so don't assert on a command spy here -- assert `commandResultsJson: []` on the history row instead.
- To assert a skip reason, pass `instanceUuids` explicitly and check `result.skipped` -- e.g. an instance already on `toVersion` skips with `"on version 2, not 1"`, and one whose current state has no mapping and no same-named target skips with `"state <s> has no mapping and does not exist in version 2"`.
- `migrateInstances` requires a `definitionStore` and, without explicit `instanceUuids`, an instance store implementing `findInstanceUuids` (the `InMemoryInstanceStore` above has it); omitting both throws before touching any instance.
- Observers still fire (`triggerEvent: "$migrated"`) after commit, same as any other transition -- assert on them the same way you would for `triggerEvent()`.

---

## Adapter Conformance (v1.0.0)

For custom `WorkflowInstanceStore` implementations (Prisma, Drizzle, TypeORM, Kysely, etc.), use the shared conformance suite from `@duraflows/core/testing`:

```ts
import { describe } from 'vitest';
import { runInstanceStoreConformance } from '@duraflows/core/testing';
import { MyInstanceStore } from '../src/my-instance-store.js';
import { MyTransactionRunner } from '../src/my-transaction-runner.js';

describe('MyInstanceStore (conformance)', () => {
  runInstanceStoreConformance('my-adapter', {
    setup: async () => {
      // Construct your store + transaction runner against a real (or in-memory) database
      const store = new MyInstanceStore(db);
      const transactionRunner = new MyTransactionRunner(db);
      return {
        store,
        transactionRunner,
        teardown: async () => {
          await db.destroy();
        },
      };
    },
  });
});
```

The suite verifies:

- `create`/`findByUuid` round-trip an instance; `findByUuid` returns `null` for an unknown UUID
- `update` persists the mutable fields, enforces optimistic concurrency on `version` (a stale version throws), and does NOT modify `metadata` (write-once after `create`)
- `findExpired` returns past-due instances and honors `limit`
- **(v6.0.0)** `timeoutRetry` round-trips; `findExpired` skips parked and not-yet-due retries and orders by `timeoutRetry?.retryAt ?? expiresAt`; `findParkedTimeouts` filters, orders and limits parked instances
- `definitionVersion` round-trips through `create`/`update`/`findByUuid`
- **(v7.0.0)** `countInstances` filters by workflow, definition version and excluded states; an empty `excludeStates` counts every matching instance
- **(v7.1.0, optional)** `findInstanceUuids` pages one workflow version's UUIDs ascending, honoring `afterUuid` and `limit` -- skipped when the store doesn't implement it
- **(v7.2.0, optional)** `findInstanceUuids`'s `states`/`excludeStates` hints -- tolerant: a store that filters exactly and one that ignores the hints both pass; skipped when the store doesn't implement the method

It does not exercise row locking or `SKIP LOCKED`; cover those in your adapter's own integration tests. Sibling suites in the same subpath: `runDefinitionStoreConformance` for a `WorkflowDefinitionStore`, and `runTransactionRunnerConformance` for a runner that implements `afterCommit` (after-commit delivery and savepoint isolation of nested calls).

A passing run is the contract guarantee that your adapter works with the runtime. `@duraflows/pg` and `@duraflows/kysely` both run it in CI.

---

## Testing NestJS Integration

### Module Compilation

```ts
import { Test, TestingModule } from '@nestjs/testing';
import { WorkflowModule, WorkflowService } from '@duraflows/nestjs';

describe('WorkflowModule', () => {
  let moduleRef: TestingModule;

  beforeEach(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        WorkflowModule.forRoot({
          workflows: [myWorkflow],
          persistence: {
            instanceStore: new InMemoryInstanceStore(),
            historyStore: new InMemoryHistoryStore(),
            transactionRunner: new InMemoryTransactionRunner(),
            // definitionStore: new InMemoryDefinitionStore(), // (v5.0.0) optional -- omit to leave versioning inert
          },
        }),
      ],
    }).compile();
  });

  it('provides WorkflowService', () => {
    const service = moduleRef.get(WorkflowService);
    expect(service).toBeDefined();
  });
});
```

---

## Testing PostgreSQL Stores (Unit)

Mock the `pg` Pool and PoolClient:

```ts
import { vi } from 'vitest';
import type { WorkflowInstance } from '@duraflows/core';

function createMockPool(queryResult = { rows: [] }) {
  return { query: vi.fn().mockResolvedValue(queryResult) } as unknown as Pool;
}

// (v5.0.0) definitionVersion is a required field on WorkflowInstance -- a
// literal fixture that omits it fails to typecheck. Use `null` only for a
// fixture that deliberately represents a legacy, pre-versioning row.
const sampleInstance: WorkflowInstance = {
  uuid: '11111111-1111-1111-1111-111111111111',
  workflowName: 'order',
  currentState: 'new',
  version: 0,
  definitionVersion: 1,
  expiresAt: null,
  lastTransitionAt: new Date('2025-06-15T12:00:00.000Z'),
  context: {},
  metadata: {},
  createdAt: new Date('2025-06-15T12:00:00.000Z'),
  updatedAt: new Date('2025-06-15T12:00:00.000Z'),
};

it('inserts instance with correct SQL', async () => {
  const pool = createMockPool();
  const store = new PgWorkflowInstanceStore(pool);

  await store.create(sampleInstance);

  const [sql, params] = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0];
  expect(sql).toContain('INSERT INTO workflow_instances');
  expect(params[0]).toBe(sampleInstance.uuid);
});
```

---

## History Assertion Patterns

```ts
const history = await historyStore.findByInstanceUuid(instance.uuid);

// Assert record count
expect(history).toHaveLength(3);

// Assert individual record
expect(history[0]).toMatchObject({
  fromState: 'new',
  eventName: 'PaymentReceived',
  toState: 'exportable',
  outcome: 'success',
});

// Assert command results within a record
expect(history[0].commandResults).toHaveLength(2);
expect(history[0].commandResults[0].ok).toBe(true);
expect(history[0].commandResults[0].code).toBe('CHARGED');

// Assert trigger metadata
expect(history[0].triggerMetadata?.actor).toBe('user-123');

// (v5.0.0) definitionVersion: the definition version that governed this
// transition. Optional on the public type -- undefined/null on legacy rows
// written before definition versioning existed.
expect(history[0].definitionVersion).toBe(1);

// v1.1.0 — guard-rejected row.
// findByInstanceUuid returns rows newest-first (created_at DESC), so the
// most recent row is at history[0]; locate the guard-rejected one explicitly
// instead of guessing an index.
const rejected = history.find((r) => r.outcome === 'guard-rejected');
expect(rejected).toMatchObject({
  outcome: 'guard-rejected',
  rejectedBy: 'isVerified', // ref name; null becomes undefined when read back from PG
  fromState: 'draft',
  toState: 'draft',
  commandResultsJson: [], // WorkflowHistoryRecord field name (the runtime result uses commandResults)
});
```

## Event idempotency testing

Use optional transactional `WorkflowIdempotencyStore` with the same rollback-capable runner as workflow state/history. Keys identify a single occurrence per instance; fingerprints are caller-provided and compare exactly, including presence. Keyed first results and replays are JSON snapshots.

Assert that duplicate requests return the original `historyUuid` and full result even after state changes/migration. Verify guards, commands, `onEnter`, observers, history, and instance versions do not change on replay. Include self-transitions and command-only events; merely checking that an old event becomes invalid misses duplicate side effects.

Test committed routed failures and guard rejections: they replay; only a new key reevaluates a guard. Test command/entry/receipt/serialization errors, failed savepoints, and outer rollback: all database writes and receipts disappear, so retry can execute. Verify returned-result mutation cannot alter stored receipts. Validate Unicode byte bounds, null, fingerprint-without-key, different events/fingerprints, and configured versus unsupported storage.

`runIdempotencyStoreConformance(label, harness)` checks reservation/completion, exact keys, transaction requirements, and rollback/savepoint behavior. Its harness supplies store, runner, existing instance UUID, transactional `withInstanceLock(work)`, and teardown. Real PostgreSQL tests with separate connections must also race duplicates against commit and rollback; an in-memory double cannot prove locks. Test transaction-bound Kysely providers, NestJS sync/async modules, typed service forwarding, HTTP replay/409, and DTO null rejection.

Event idempotency does not make pre-rollback external effects exactly once. Tests should not assume commands run once across failed transactions. Existing unkeyed fixtures should compile and run without the optional store/table.

## Testing durable command progress

Use persistence with optional `executionStore` and a rollback-capable runner implementing `isTransactionActive()`. Drive a fake clock and explicit `processPendingExecutions()` polls; each processes at most one command per execution. Avoid real sleeps.

Cover acceptance rollback, matching duplicate keys, event/fingerprint conflicts, frozen JSON input, and guard evaluation only at acceptance. Restart the runtime after a checkpoint; assert earlier handlers are not invoked, context restores, and the next command retains its ordinal and downstream key across retry. Inspect `getExecution` while instance state/history remain unchanged until full completion. Include entry chains, routed failures, best-effort failures and unrouted business failure parking.

For transactional commands, write business data through the adapter's active connection, fail a later checkpoint, and prove the matching write rolls back while earlier checkpoints/writes remain. Cover heartbeat within that transaction. Use real PostgreSQL connections for concurrent enqueue, live-lease exclusion, expired takeover and stale-owner fencing; a snapshot-only in-memory runner cannot prove concurrency safety. Assert repeated lease expiration reaches the attempt limit. Test external effect/checkpoint uncertainty with a fake downstream deduplicator.

Verify busy-instance protection for synchronous events, timeouts, rearm and migration; retry/cancel state restrictions; outer-transaction worker refusal; defaults without migration 008; migration artifact upgrade/down; both NestJS factory modes, exported `WORKFLOW_EXECUTION_STORE`, HTTP enqueue/read/process/retry/cancel and input validation. Use the repository's shared `database-durable-cases.ts` as a real-adapter example and `docs/durable-execution.md` for guarantees.

Include a timeout starvation regression with batch limit 1 and an older occupied instance ahead of an eligible one. Inject failures after real checkpoint/history database writes to prove rollback, and test that returned business failures commit transactional writes with their journal entry.

### Durable recovery and version retirement

- `listDefinitionVersions().activeInstances` counts distinct instances requiring a version through either a nonterminal stamp or a pending/running/parked queued snapshot. One instance can retain two versions. Stop producers accepting the retiring version before using a zero count.
- Custom durable stores implement optional `countInstancesUsingDefinition({ workflowName, definitionVersion, excludeStates })` for version inspection. Count the distinct union in one consistent read; state exclusions apply only to stamped instances and an omitted captured version means 1. Without this capability, inspection throws; ordinary durable processing still works. Also implement optional `countUnfinishedExecutionsUsingDefinition({ workflowName, definitionVersion })` (pending/running/parked executions captured under the version): the startup executability check uses it to check versions queued executions of `versionPolicy: "latest"` workflows still run, and skips those workflows without it.
- A queued command whose result or context cannot be checkpointed (NUL, an unpaired surrogate, a BigInt) parks the execution at once instead of retrying, since a retry would only re-run the handler.
- Omitted queued subjects reach guards and commands as `undefined`; explicit null remains null. Test default parameters through acceptance, retries and entry chains.
- Runtime-generated persisted diagnostics replace NUL and unpaired surrogates and are bounded to 2,000 UTF-16 code units without splitting a pair. Test retry/parking and converted best-effort failures against both real database adapters. Application business payloads are not sanitized.
