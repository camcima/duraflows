import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  WorkflowRuntime,
  InMemoryDefinitionRegistry,
  InMemoryCommandRegistry,
  InMemoryGuardRegistry,
  DurableExecutionStateError,
  WorkflowError,
} from '../../src/index.js';
import type {
  WorkflowCommand,
  WorkflowDefinition,
  WorkflowExecutionContext,
  WorkflowExecutionStore,
  WorkflowInstanceStore,
  WorkflowRuntimeOptions,
} from '../../src/index.js';
import {
  createInMemoryPersistence,
  InMemoryDefinitionStore,
} from '../helpers/in-memory-persistence.js';

const NUL = String.fromCharCode(0);
const LONE_SURROGATE = String.fromCharCode(0xd800);

afterEach(() => {
  vi.restoreAllMocks();
});

/** What the runtime promises the commands it runs, on the synchronous, timeout and durable paths. */
function setup(
  definition: WorkflowDefinition,
  commands: Record<string, WorkflowCommand | WorkflowCommand['execute']>,
  options: Partial<WorkflowRuntimeOptions> = {},
) {
  const persistence = createInMemoryPersistence({ durableExecution: true });
  let now = Date.parse('2026-01-01T00:00:00Z');
  const definitionRegistry = new InMemoryDefinitionRegistry();
  definitionRegistry.register(definition);
  const commandRegistry = new InMemoryCommandRegistry();
  for (const [name, command] of Object.entries(commands)) {
    commandRegistry.register(name, typeof command === 'function' ? { execute: command } : command);
  }
  const runtime = new WorkflowRuntime({
    ...persistence,
    definitionRegistry,
    commandRegistry,
    clock: { now: () => new Date(now) },
    ...options,
  });
  return {
    runtime,
    persistence,
    advance: (ms: number) => {
      now += ms;
    },
    create: async (context?: Record<string, unknown>) =>
      (await runtime.createInstance({ workflowName: definition.name, context })).uuid,
    context: async (uuid: string) => (await runtime.getInstance(uuid))!.context,
    /** Enqueues `eventName` and polls until the execution leaves the queue. */
    durable: async (uuid: string, eventName: string) => {
      const { uuid: id } = await runtime.enqueueEvent({
        workflowInstanceUuid: uuid,
        eventName,
        idempotencyKey: eventName,
      });
      for (let poll = 0; poll < 10; poll++) {
        if ((await runtime.getExecution(id))!.status !== 'pending') break;
        await runtime.processPendingExecutions();
      }
      return (await runtime.getExecution(id))!;
    },
  };
}

const HOUR = 3_600_000;

describe('events that stay in their state keep what their commands wrote', () => {
  const increment: WorkflowCommand['execute'] = (_subject, ctx) => {
    ctx.context.approvals = (ctx.context.approvals as number) + 1;
    return { ok: true };
  };
  const definition: WorkflowDefinition = {
    name: 'approvals',
    initialState: 'waiting',
    states: {
      waiting: {
        context: { approvals: 0 },
        events: {
          approve: { commands: [{ name: 'increment' }] },
          check: { errorState: 'failed', commands: [{ name: 'increment' }] },
          restart: { targetState: 'waiting', commands: [{ name: 'increment' }] },
          remind: { commands: [{ name: 'increment' }], timeout: { afterHours: 1 } },
        },
      },
      failed: {},
    },
  };

  it.each(['approve', 'check'])('synchronous "%s"', async (eventName) => {
    const f = setup(definition, { increment });
    const uuid = await f.create();
    await f.runtime.triggerEvent({ workflowInstanceUuid: uuid, eventName });
    await f.runtime.triggerEvent({ workflowInstanceUuid: uuid, eventName });
    expect(await f.context(uuid)).toEqual({ approvals: 2 });
  });

  it('durable', async () => {
    const f = setup(definition, { increment });
    const uuid = await f.create();
    expect((await f.durable(uuid, 'approve')).status).toBe('completed');
    expect(await f.context(uuid)).toEqual({ approvals: 1 });
  });

  it('timeout', async () => {
    const f = setup(definition, { increment });
    const uuid = await f.create();
    f.advance(2 * HOUR);
    expect((await f.runtime.processExpiredWorkflows()).processed).toBe(1);
    expect(await f.context(uuid)).toEqual({ approvals: 1 });
  });

  it('an explicit self-transition still re-enters the state and applies its declared context', async () => {
    const f = setup(definition, { increment });
    const uuid = await f.create();
    await f.runtime.triggerEvent({ workflowInstanceUuid: uuid, eventName: 'restart' });
    expect(await f.context(uuid)).toEqual({ approvals: 0 });
    expect((await f.durable(uuid, 'restart')).status).toBe('completed');
    expect(await f.context(uuid)).toEqual({ approvals: 0 });
  });
});

describe('assigning ctx.context replaces the workflow context', () => {
  const definition: WorkflowDefinition = {
    name: 'assign',
    initialState: 'a',
    states: {
      a: { events: { go: { targetState: 'b', commands: [{ name: 'assign' }, { name: 'read' }] } } },
      b: { onEnter: { commands: [{ name: 'read' }] } },
    },
  };
  const assign: WorkflowCommand['execute'] = (_subject, ctx) => {
    ctx.context = { kept: ctx.context.kept, paymentId: 'p1' };
    return { ok: true };
  };

  it.each(['synchronous', 'durable'])('%s', async (path) => {
    const seen: unknown[] = [];
    const f = setup(definition, {
      assign,
      read: (_subject, ctx) => {
        seen.push({ ...ctx.context });
        return { ok: true };
      },
    });
    const uuid = await f.create({ kept: 1, dropped: 2 });
    if (path === 'durable') await f.durable(uuid, 'go');
    else await f.runtime.triggerEvent({ workflowInstanceUuid: uuid, eventName: 'go' });

    const expected = { kept: 1, paymentId: 'p1' };
    expect(seen).toEqual([expected, expected]);
    expect(await f.context(uuid)).toEqual(expected);
  });

  it('rejects a context that is not an object, naming the command', async () => {
    const f = setup(definition, {
      assign: (_subject, ctx) => {
        ctx.context = [] as unknown as Record<string, unknown>;
        return { ok: true };
      },
      read: () => ({ ok: true }),
    });
    const uuid = await f.create();
    await expect(
      f.runtime.triggerEvent({ workflowInstanceUuid: uuid, eventName: 'go' }),
    ).rejects.toThrow('Command "assign" set ctx.context to a value that is not an object');
    expect((await f.durable(uuid, 'go')).lastError).toContain('Command "assign" set ctx.context');
  });
});

describe('commands know which instance and event they run for', () => {
  const definition: WorkflowDefinition = {
    name: 'identity',
    version: 3,
    initialState: 'a',
    states: {
      a: {
        onEnter: { commands: [{ name: 'record' }] },
        events: {
          go: {
            targetState: 'b',
            guard: { name: 'spy' },
            commands: [{ name: 'record' }],
          },
          expire: { targetState: 'b', commands: [{ name: 'record' }], timeout: { afterHours: 1 } },
        },
      },
      b: { onEnter: { commands: [{ name: 'record' }] } },
    },
  };
  const identityOf = (ctx: WorkflowExecutionContext) => ({
    workflowInstanceUuid: ctx.workflowInstanceUuid,
    workflowName: ctx.workflowName,
    definitionVersion: ctx.definitionVersion,
    eventName: ctx.eventName,
  });

  it.each([
    ['synchronous', 'go'],
    ['durable', 'go'],
    ['timeout', 'expire'],
  ])('%s', async (path, eventName) => {
    const commands: unknown[] = [];
    const guards: unknown[] = [];
    const guardRegistry = new InMemoryGuardRegistry();
    guardRegistry.register('spy', {
      name: 'spy',
      evaluate: (_subject, ctx) => {
        guards.push(identityOf(ctx));
        return true;
      },
    });
    const f = setup(
      definition,
      {
        record: (_subject, ctx) => {
          commands.push(identityOf(ctx));
          return { ok: true };
        },
      },
      { guardRegistry },
    );
    const uuid = await f.create();
    if (path === 'synchronous')
      await f.runtime.triggerEvent({ workflowInstanceUuid: uuid, eventName });
    else if (path === 'durable') await f.durable(uuid, eventName);
    else {
      f.advance(2 * HOUR);
      await f.runtime.processExpiredWorkflows();
    }

    const base = { workflowInstanceUuid: uuid, workflowName: 'identity', definitionVersion: 3 };
    const onEnter = { ...base, eventName: 'onEnter' };
    const event = { ...base, eventName };
    expect(commands).toEqual([onEnter, event, onEnter]);
    expect(guards).toEqual(path === 'timeout' ? [] : [event]);
  });
});

describe('timeout commands get a retry-stable idempotency key', () => {
  it('repeats the key across attempts, and gives every command its own', async () => {
    const attempts: Array<Array<{ key: string; attempt: number }>> = [];
    let fail = true;
    const record: WorkflowCommand['execute'] = (_subject, ctx) => {
      attempts.at(-1)!.push({ key: ctx.timeout!.idempotencyKey, attempt: ctx.timeout!.attempt });
      return { ok: true };
    };
    const f = setup(
      {
        name: 'expiring',
        initialState: 'a',
        states: {
          a: {
            events: {
              onEnter: {
                targetState: 'b',
                commands: [{ name: 'record' }, { name: 'record' }],
                timeout: { afterHours: 1 },
              },
            },
          },
          b: { onEnter: { targetState: 'c', commands: [{ name: 'record' }] } },
          c: { onEnter: { commands: [{ name: 'record' }, { name: 'last' }] } },
        },
      },
      {
        record,
        last: () => {
          if (fail) throw new Error('offline');
          return { ok: true };
        },
      },
    );
    const uuid = await f.create();
    for (let sweep = 0; sweep < 3; sweep++) {
      fail = sweep < 2;
      attempts.push([]);
      f.advance(2 * HOUR);
      await f.runtime.processExpiredWorkflows();
    }

    const keys = attempts.map((commands) => commands.map(({ key }) => key));
    expect(new Set(keys[0]).size).toBe(4);
    expect(keys[0].every((key) => key.startsWith(uuid))).toBe(true);
    expect(keys[1]).toEqual(keys[0]);
    expect(keys[2]).toEqual(keys[0]);
    expect(attempts.map((commands) => commands[0].attempt)).toEqual([1, 2, 3]);
    expect((await f.runtime.getInstance(uuid))!.currentState).toBe('c');
  });

  it('is absent outside timeout processing', async () => {
    const seen: unknown[] = [];
    const f = setup(
      {
        name: 'plain',
        initialState: 'a',
        states: { a: { events: { go: { commands: [{ name: 'spy' }] } } } },
      },
      {
        spy: (_subject, ctx) => {
          seen.push(ctx.timeout);
          return { ok: true };
        },
      },
    );
    await f.runtime.triggerEvent({ workflowInstanceUuid: await f.create(), eventName: 'go' });
    expect(seen).toEqual([undefined]);
  });
});

describe('unstorable command output on the synchronous path', () => {
  const definition: WorkflowDefinition = {
    name: 'unstorable',
    initialState: 'a',
    states: {
      a: { events: { go: { targetState: 'b', commands: [{ name: 'bad' }, { name: 'after' }] } } },
      b: {},
    },
  };

  it.each([
    [
      'a result with a NUL',
      () => ({ ok: true, message: NUL }),
      'Command "bad" returned a result PostgreSQL cannot store',
    ],
    [
      'a result with a BigInt',
      () => ({ ok: true, metadata: { n: 1n } }),
      'Command "bad" returned a result PostgreSQL cannot store',
    ],
    ['nothing', () => undefined as never, 'Command "bad" must return a CommandResult'],
  ])('fails right after the command that returned %s', async (_label, bad, message) => {
    const after = vi.fn(() => ({ ok: true }));
    const f = setup(definition, { bad, after });
    const trigger = f.runtime.triggerEvent({
      workflowInstanceUuid: await f.create(),
      eventName: 'go',
    });
    await expect(trigger).rejects.toThrow(WorkflowError);
    await expect(trigger).rejects.toThrow(message);
    expect(after).not.toHaveBeenCalled();
  });

  it('names the command that left an unstorable context', async () => {
    const f = setup(definition, {
      bad: (_subject, ctx) => {
        ctx.context.note = LONE_SURROGATE;
        return { ok: true };
      },
      after: () => ({ ok: true }),
    });
    await expect(
      f.runtime.triggerEvent({ workflowInstanceUuid: await f.create(), eventName: 'go' }),
    ).rejects.toThrow('Command "bad" left a context PostgreSQL cannot store');
  });

  it('records a best-effort command with an unstorable result as failed and continues', async () => {
    const f = setup(definition, {
      bad: { bestEffort: true, execute: () => ({ ok: true, message: NUL }) },
      after: () => ({ ok: true }),
    });
    const result = await f.runtime.triggerEvent({
      workflowInstanceUuid: await f.create(),
      eventName: 'go',
    });
    expect(result).toMatchObject({
      outcome: 'success',
      commandResults: [{ ok: false, code: 'BEST_EFFORT_THROWN' }, { ok: true }],
    });
  });
});

describe('durable executions that can never succeed', () => {
  it('rejects a retry after a recorded business failure and leaves the execution parked', async () => {
    const decline = vi.fn(() => ({ ok: false, message: 'declined' }));
    const f = setup(
      {
        name: 'declined',
        initialState: 'a',
        states: { a: { events: { pay: { commands: [{ name: 'decline' }] } } } },
      },
      { decline },
    );
    const execution = await f.durable(await f.create(), 'pay');
    expect(execution.status).toBe('parked');

    const retry = f.runtime.retryExecution(execution.uuid);
    await expect(retry).rejects.toThrow(DurableExecutionStateError);
    await expect(retry).rejects.toThrow(/cannot succeed.*cancel/i);
    expect((await f.runtime.getExecution(execution.uuid))!.status).toBe('parked');
    expect((await f.runtime.cancelExecution(execution.uuid)).status).toBe('cancelled');
  });

  it('parks on the first attempt when the onEnter chain is too deep', async () => {
    const f = setup(
      {
        name: 'deep',
        initialState: 'a',
        states: {
          a: { events: { go: { targetState: 'b' } } },
          b: { onEnter: { targetState: 'c' } },
          c: { onEnter: { targetState: 'd' } },
          d: {},
        },
      },
      {},
      { maxOnEnterDepth: 1 },
    );
    const { uuid: id } = await f.runtime.enqueueEvent({
      workflowInstanceUuid: await f.create(),
      eventName: 'go',
      idempotencyKey: 'go',
    });
    expect((await f.runtime.processPendingExecutions()).parked).toEqual([id]);
    expect(await f.runtime.getExecution(id)).toMatchObject({
      status: 'parked',
      lastError: expect.stringContaining('exceeded maximum depth') as string,
    });
  });
});

describe('version checks', () => {
  const v1: WorkflowDefinition = {
    name: 'versioned',
    version: 1,
    initialState: 'a',
    states: { a: { events: { go: { targetState: 'b', commands: [{ name: 'old' }] } } }, b: {} },
  };
  const old: WorkflowCommand['execute'] = () => ({ ok: true });

  it('a migration dry run reports busy instances as failures, like the real run', async () => {
    const definitionStore = new InMemoryDefinitionStore();
    const f = setup(v1, { old }, { definitionStore });
    await f.runtime.enqueueEvent({
      workflowInstanceUuid: await f.create(),
      eventName: 'go',
      idempotencyKey: 'k',
    });
    const next = setup({ ...v1, version: 2 }, { old }, { ...f.persistence, definitionStore });
    const input = { workflowName: 'versioned', fromVersion: 1, toVersion: 2 };
    const dryRun = await next.runtime.migrateInstances({ ...input, dryRun: true });
    const real = await next.runtime.migrateInstances(input);
    expect(real.failed).toHaveLength(1);
    expect(dryRun).toEqual({ ...real, dryRun: true });
  });

  describe('a failed executability check', () => {
    async function failing() {
      const definitionStore = new InMemoryDefinitionStore();
      const f = setup(v1, { old }, { definitionStore });
      await f.create();
      const next = setup(
        { ...v1, version: 2, states: { a: { events: { go: { targetState: 'b' } } }, b: {} } },
        {},
        { ...f.persistence, definitionStore },
      );
      return { next, listVersions: vi.spyOn(definitionStore, 'listVersions') };
    }

    it('is not repeated by every lazy call, but is by an explicit initialize()', async () => {
      const { next, listVersions } = await failing();
      for (let call = 0; call < 3; call++) await expect(next.create()).rejects.toThrow('[old]');
      expect(listVersions).toHaveBeenCalledTimes(1);
      await expect(next.runtime.initialize()).rejects.toThrow('[old]');
      expect(listVersions).toHaveBeenCalledTimes(2);
    });

    it('is repeated by a lazy call once the cooldown passes', async () => {
      const { next, listVersions } = await failing();
      const time = vi.spyOn(performance, 'now').mockReturnValue(1_000);
      await expect(next.create()).rejects.toThrow('[old]');
      time.mockReturnValue(6_001);
      await expect(next.create()).rejects.toThrow('[old]');
      expect(listVersions).toHaveBeenCalledTimes(2);
    });

    it('is repeated right after a migration, which may have fixed it', async () => {
      const { next } = await failing();
      await expect(next.create()).rejects.toThrow('[old]');
      await next.runtime.migrateInstances({
        workflowName: 'versioned',
        fromVersion: 1,
        toVersion: 2,
      });
      await expect(next.create()).resolves.toEqual(expect.any(String));
    });
  });
});

describe('durable worker reads', () => {
  const definition: WorkflowDefinition = {
    name: 'reads',
    initialState: 'a',
    states: { a: { events: { go: { targetState: 'b', commands: [{ name: 'work' }] } } }, b: {} },
  };

  it('lists due executions through findDueRefs when the store has it', async () => {
    const f = setup(definition, { work: () => ({ ok: true }) });
    const store: WorkflowExecutionStore = f.persistence.executionStore!;
    const listDue = store.findDue.bind(store);
    const findDue = vi.spyOn(store, 'findDue');
    store.findDueRefs = async (limit, now) =>
      (await listDue(limit, now)).map(({ uuid, workflowInstanceUuid }) => ({
        uuid,
        workflowInstanceUuid,
      }));

    expect((await f.durable(await f.create(), 'go')).status).toBe('completed');
    expect(findDue).not.toHaveBeenCalled();
  });

  it('does not read the execution again after its command has been recorded', async () => {
    const f = setup(definition, { work: () => ({ ok: true }) });
    const store = f.persistence.executionStore!;
    await f.runtime.enqueueEvent({
      workflowInstanceUuid: await f.create(),
      eventName: 'go',
      idempotencyKey: 'go',
    });
    const update = vi.spyOn(store, 'update');
    const read = vi.spyOn(store, 'findByUuid');

    expect((await f.runtime.processPendingExecutions()).completed).toHaveLength(1);
    expect(Math.max(...read.mock.invocationCallOrder)).toBeLessThan(
      Math.max(...update.mock.invocationCallOrder),
    );
  });

  it('claims and sweeps through tryLockByUuid when the store has it', async () => {
    const f = setup(
      {
        name: 'try-lock',
        initialState: 'a',
        states: {
          a: {
            events: {
              go: { targetState: 'b' },
              expire: { targetState: 'b', timeout: { afterHours: 1 } },
            },
          },
          b: {},
        },
      },
      {},
    );
    const tryLock = vi.fn(async (_uuid: string) => null);
    const store: WorkflowInstanceStore = f.persistence.instanceStore;
    store.tryLockByUuid = tryLock;
    const queued = await f.create();
    const execution = await f.runtime.enqueueEvent({
      workflowInstanceUuid: queued,
      eventName: 'go',
      idempotencyKey: 'go',
    });
    const expiring = await f.create();
    f.advance(2 * HOUR);

    expect(await f.runtime.processPendingExecutions()).toMatchObject({
      processed: 0,
      skipped: [execution.uuid],
      failed: [],
    });
    expect(await f.runtime.processExpiredWorkflows()).toMatchObject({ processed: 0, failed: [] });
    expect(tryLock.mock.calls).toEqual([[queued], [expiring]]);
  });
});
