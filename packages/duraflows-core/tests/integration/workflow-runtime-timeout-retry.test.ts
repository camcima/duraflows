import { describe, it, expect, beforeEach, vi } from 'vitest';
import { WorkflowRuntime } from '../../src/runtime/workflow-runtime.js';
import { InMemoryDefinitionRegistry } from '../../src/registry/definition-registry.js';
import { InMemoryCommandRegistry } from '../../src/registry/command-registry.js';
import { WorkflowValidator } from '../../src/validation/workflow-validator.js';
import { WorkflowCompiler } from '../../src/compilation/workflow-compiler.js';
import { InvalidArgumentError, WorkflowInstanceNotFoundError } from '../../src/errors/index.js';
import { createInMemoryPersistence } from '../helpers/in-memory-persistence.js';
import type { WorkflowInstance } from '../../src/types/runtime.js';

describe('processExpiredWorkflows retry scheduling and parking', () => {
  let now: number;
  let persistence: ReturnType<typeof createInMemoryPersistence>;
  let runtime: WorkflowRuntime;
  let brokenFails: boolean;
  let failure: unknown;

  const minutes = (n: number) => n * 60_000;

  beforeEach(() => {
    now = new Date('2026-01-01T00:00:00Z').getTime();
    brokenFails = true;
    failure = new Error('js boom');
    persistence = createInMemoryPersistence();
    const definitionRegistry = new InMemoryDefinitionRegistry({
      validator: new WorkflowValidator(),
      compiler: new WorkflowCompiler(),
    });
    const commandRegistry = new InMemoryCommandRegistry();
    definitionRegistry.register({
      name: 'broken',
      initialState: 'start',
      states: {
        start: {
          events: {
            expire: {
              targetState: 'done',
              commands: [{ name: 'flaky' }],
              timeout: { afterMinutes: 1 },
            },
            fix: { targetState: 'fixed' },
          },
        },
        done: {},
        fixed: {},
      },
    });
    definitionRegistry.register({
      name: 'healthy',
      initialState: 'start',
      states: {
        start: { events: { expire: { targetState: 'done', timeout: { afterMinutes: 1 } } } },
        done: {},
      },
    });
    commandRegistry.register('flaky', {
      execute: async () => {
        if (brokenFails) throw failure;
        return { ok: true };
      },
    });
    runtime = new WorkflowRuntime({
      definitionRegistry,
      commandRegistry,
      ...persistence,
      clock: { now: () => new Date(now) },
      timeoutRetry: { initialDelayMs: minutes(1), maxDelayMs: minutes(4), maxAttempts: 3 },
    });
  });

  const stored = async (uuid: string): Promise<WorkflowInstance> =>
    (await persistence.instanceStore.findByUuid(uuid))!;

  it('lets healthy instances progress past a batch of failing ones (starvation regression)', async () => {
    const broken = [];
    for (let i = 0; i < 3; i++)
      broken.push(await runtime.createInstance({ workflowName: 'broken' }));
    now += 1000;
    const healthy = [
      await runtime.createInstance({ workflowName: 'healthy' }),
      await runtime.createInstance({ workflowName: 'healthy' }),
    ];
    now += minutes(5);

    for (let sweep = 0; sweep < 3; sweep++) await runtime.processExpiredWorkflows({ limit: 2 });

    for (const h of healthy) expect((await stored(h.uuid)).currentState).toBe('done');
    for (const b of broken) expect((await stored(b.uuid)).timeoutRetry?.attempts).toBe(1);
  });

  it('schedules a retry after a failure and skips the instance until it is due', async () => {
    const instance = await runtime.createInstance({ workflowName: 'broken' });
    now += minutes(5);

    const first = await runtime.processExpiredWorkflows();

    expect(first.failed).toEqual([
      { uuid: instance.uuid, error: 'js boom', attempts: 1, retryAt: new Date(now + minutes(1)) },
    ]);
    expect(first.parked).toEqual([]);
    expect((await stored(instance.uuid)).timeoutRetry).toEqual({
      attempts: 1,
      lastError: 'js boom',
      retryAt: new Date(now + minutes(1)),
      parkedAt: null,
    });

    const tooEarly = await runtime.processExpiredWorkflows();
    expect(tooEarly.failed).toEqual([]);

    now += minutes(1) + 1;
    const second = await runtime.processExpiredWorkflows();
    expect(second.failed[0]).toMatchObject({ attempts: 2, retryAt: new Date(now + minutes(2)) });
  });

  it('parks after maxAttempts and never picks a parked instance again', async () => {
    const instance = await runtime.createInstance({ workflowName: 'broken' });
    now += minutes(5);
    await runtime.processExpiredWorkflows();
    now += minutes(1) + 1;
    await runtime.processExpiredWorkflows();
    now += minutes(2) + 1;

    const third = await runtime.processExpiredWorkflows();

    expect(third.parked).toEqual([{ uuid: instance.uuid, error: 'js boom' }]);
    expect(third.failed[0]).toMatchObject({ attempts: 3, retryAt: null });
    expect((await stored(instance.uuid)).timeoutRetry).toMatchObject({
      attempts: 3,
      retryAt: null,
      parkedAt: new Date(now),
    });

    now += minutes(600);
    const later = await runtime.processExpiredWorkflows();
    expect(later.failed).toEqual([]);
    expect(later.processed).toBe(0);
  });

  it('clears the retry state when a retry finally succeeds', async () => {
    const instance = await runtime.createInstance({ workflowName: 'broken' });
    now += minutes(5);
    await runtime.processExpiredWorkflows();
    brokenFails = false;
    now += minutes(1) + 1;

    const result = await runtime.processExpiredWorkflows();

    expect(result.processed).toBe(1);
    expect((await stored(instance.uuid)).currentState).toBe('done');
    expect((await stored(instance.uuid)).timeoutRetry).toBeNull();
  });

  it('clears the retry state (and un-parks) when a user moves the instance on', async () => {
    const instance = await runtime.createInstance({ workflowName: 'broken' });
    now += minutes(5);
    for (const step of [0, minutes(1) + 1, minutes(2) + 1]) {
      now += step;
      await runtime.processExpiredWorkflows();
    }
    expect((await stored(instance.uuid)).timeoutRetry?.parkedAt).not.toBeNull();

    await runtime.triggerEvent({ workflowInstanceUuid: instance.uuid, eventName: 'fix' });

    expect((await stored(instance.uuid)).currentState).toBe('fixed');
    expect((await stored(instance.uuid)).timeoutRetry).toBeNull();
  });

  it.each([
    [
      'the state changed',
      (i: WorkflowInstance): WorkflowInstance | null => ({ ...i, currentState: 'elsewhere' }),
    ],
    [
      'another sweep already recorded this failure',
      (i: WorkflowInstance): WorkflowInstance | null => ({
        ...i,
        timeoutRetry: { attempts: 1, lastError: 'x', retryAt: new Date(now), parkedAt: null },
      }),
    ],
    ['the instance was deleted', (): WorkflowInstance | null => null],
    [
      // Still expired and still due, so only the deadline comparison can stop it.
      'only the deadline changed',
      (i: WorkflowInstance): WorkflowInstance | null => ({
        ...i,
        expiresAt: new Date(i.expiresAt!.getTime() - 1000),
      }),
    ],
  ])('records nothing when %s before the failure is recorded', async (_label, alter) => {
    const instance = await runtime.createInstance({ workflowName: 'broken' });
    now += minutes(5);
    const originalLock = persistence.instanceStore.lockByUuid.bind(persistence.instanceStore);
    let locks = 0;
    vi.spyOn(persistence.instanceStore, 'lockByUuid').mockImplementation(async (uuid) => {
      const found = await originalLock(uuid);
      locks++;
      // Lock 1: the failing attempt. Lock 2: the failure-recording transaction.
      return locks === 2 && found ? alter(found) : found;
    });

    const result = await runtime.processExpiredWorkflows();

    expect(result.failed).toEqual([{ uuid: instance.uuid, error: 'js boom' }]);
    expect((await stored(instance.uuid)).timeoutRetry).toBeNull();
  });

  it.each([
    [
      'scheduled a later retry for',
      (): WorkflowInstance['timeoutRetry'] => ({
        attempts: 1,
        lastError: 'x',
        retryAt: new Date(now + minutes(1)),
        parkedAt: null,
      }),
    ],
    [
      'parked',
      (): WorkflowInstance['timeoutRetry'] => ({
        attempts: 3,
        lastError: 'x',
        retryAt: null,
        parkedAt: new Date(now),
      }),
    ],
  ])("skips an instance another worker %s after this sweep's scan", async (_label, retryState) => {
    const instance = await runtime.createInstance({ workflowName: 'broken' });
    now += minutes(5);
    const originalLock = persistence.instanceStore.lockByUuid.bind(persistence.instanceStore);
    vi.spyOn(persistence.instanceStore, 'lockByUuid').mockImplementation(async (uuid) => {
      const found = await originalLock(uuid);
      return found && { ...found, timeoutRetry: retryState() };
    });

    const result = await runtime.processExpiredWorkflows();

    expect(result).toMatchObject({ processed: 0, failed: [] });
    expect((await stored(instance.uuid)).currentState).toBe('start');
  });

  it('still completes the sweep and warns when recording the failure itself fails', async () => {
    const instance = await runtime.createInstance({ workflowName: 'broken' });
    now += minutes(5);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const originalUpdate = persistence.instanceStore.update.bind(persistence.instanceStore);
    vi.spyOn(persistence.instanceStore, 'update').mockImplementation(async (i) => {
      if (i.timeoutRetry) throw new Error('database unavailable');
      return originalUpdate(i);
    });

    const result = await runtime.processExpiredWorkflows();

    expect(result.failed).toEqual([{ uuid: instance.uuid, error: 'js boom' }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('database unavailable'));
    warn.mockRestore();
  });

  it('warns with the thrown value when recording fails with a non-Error', async () => {
    const instance = await runtime.createInstance({ workflowName: 'broken' });
    now += minutes(5);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const originalUpdate = persistence.instanceStore.update.bind(persistence.instanceStore);
    vi.spyOn(persistence.instanceStore, 'update').mockImplementation(async (i) => {
      // oxlint-disable-next-line typescript/only-throw-error -- deliberately non-Error: exercises the non-Error thrown-value path
      if (i.timeoutRetry) throw 'connection reset';
      return originalUpdate(i);
    });

    const result = await runtime.processExpiredWorkflows();

    expect(result.failed).toEqual([{ uuid: instance.uuid, error: 'js boom' }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection reset'));
    warn.mockRestore();
  });

  const throwingMessage = new Error('hidden');
  Object.defineProperty(throwingMessage, 'message', {
    get() {
      throw new Error('message getter');
    },
  });
  it.each([
    ['a null-prototype object', Object.create(null) as unknown, '[object Object]'],
    [
      'a value whose toString throws',
      {
        toString() {
          throw new Error('toString');
        },
      },
      '[object Object]',
    ],
    [
      'a value whose Symbol.toPrimitive throws',
      {
        [Symbol.toPrimitive]() {
          throw new Error('toPrimitive');
        },
      },
      '[object Object]',
    ],
    ['an Error whose message getter throws', throwingMessage, 'unknown error'],
  ])('keeps sweeping the batch when a command throws %s', async (_label, thrown, described) => {
    failure = thrown;
    const healthyBefore = await runtime.createInstance({ workflowName: 'healthy' });
    now += 1000;
    const broken = await runtime.createInstance({ workflowName: 'broken' });
    now += 1000;
    const healthyAfter = await runtime.createInstance({ workflowName: 'healthy' });
    now += minutes(5);

    const result = await runtime.processExpiredWorkflows();

    expect(result.processed).toBe(2);
    expect(result.failed).toEqual([
      { uuid: broken.uuid, error: described, attempts: 1, retryAt: new Date(now + minutes(1)) },
    ]);
    expect((await stored(healthyBefore.uuid)).currentState).toBe('done');
    expect((await stored(healthyAfter.uuid)).currentState).toBe('done');
    expect((await stored(broken.uuid)).timeoutRetry?.lastError).toBe(described);
  });

  it('keeps sweeping the batch when recording a failure throws a null-prototype object', async () => {
    const broken = await runtime.createInstance({ workflowName: 'broken' });
    now += 1000;
    const healthy = await runtime.createInstance({ workflowName: 'healthy' });
    now += minutes(5);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const originalUpdate = persistence.instanceStore.update.bind(persistence.instanceStore);
    vi.spyOn(persistence.instanceStore, 'update').mockImplementation(async (i) => {
      if (i.timeoutRetry) throw Object.create(null);
      return originalUpdate(i);
    });

    const result = await runtime.processExpiredWorkflows();

    expect(result.failed).toEqual([{ uuid: broken.uuid, error: 'js boom' }]);
    expect((await stored(healthy.uuid)).currentState).toBe('done');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[object Object]'));
    warn.mockRestore();
  });

  it('reports the same sanitized, capped error text it persists', async () => {
    failure = new Error(`bad\u0000\ud800${'x'.repeat(3000)}`);
    const instance = await runtime.createInstance({ workflowName: 'broken' });
    now += minutes(5);

    const first = await runtime.processExpiredWorkflows();
    now += minutes(1) + 1;
    await runtime.processExpiredWorkflows();
    now += minutes(2) + 1;
    const third = await runtime.processExpiredWorkflows();

    const lastError = (await stored(instance.uuid)).timeoutRetry!.lastError;
    expect(lastError).toHaveLength(2000);
    expect(lastError.startsWith('bad\uFFFD\uFFFDxxx')).toBe(true);
    expect(first.failed[0].error).toBe(lastError);
    expect(third.failed[0].error).toBe(lastError);
    expect(third.parked).toEqual([{ uuid: instance.uuid, error: lastError }]);
  });

  it('sanitizes and caps the error text when the failure is not recorded', async () => {
    failure = new Error(`bad\u0000${'x'.repeat(3000)}`);
    const instance = await runtime.createInstance({ workflowName: 'broken' });
    now += minutes(5);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const originalUpdate = persistence.instanceStore.update.bind(persistence.instanceStore);
    vi.spyOn(persistence.instanceStore, 'update').mockImplementation(async (i) => {
      if (i.timeoutRetry) throw new Error('database unavailable');
      return originalUpdate(i);
    });

    const result = await runtime.processExpiredWorkflows();

    expect(result.failed).toEqual([{ uuid: instance.uuid, error: `bad\uFFFD${'x'.repeat(1996)}` }]);
    warn.mockRestore();
  });

  it('rejects an invalid timeoutRetry option at construction', () => {
    expect(
      () =>
        new WorkflowRuntime({
          definitionRegistry: new InMemoryDefinitionRegistry(),
          commandRegistry: new InMemoryCommandRegistry(),
          ...createInMemoryPersistence(),
          clock: { now: () => new Date() },
          timeoutRetry: { maxAttempts: 0 },
        }),
    ).toThrow(InvalidArgumentError);
  });

  describe('operator API', () => {
    const parkBroken = async (): Promise<WorkflowInstance> => {
      const instance = await runtime.createInstance({ workflowName: 'broken' });
      now += minutes(5);
      for (const step of [0, minutes(1) + 1, minutes(2) + 1]) {
        now += step;
        await runtime.processExpiredWorkflows();
      }
      return instance;
    };

    it('findParkedTimeouts lists parked instances, filtered by workflow name', async () => {
      const instance = await parkBroken();

      expect((await runtime.findParkedTimeouts()).map((i) => i.uuid)).toEqual([instance.uuid]);
      expect(await runtime.findParkedTimeouts({ workflowName: 'healthy' })).toEqual([]);
    });

    it('findParkedTimeouts rejects an invalid limit', async () => {
      await expect(runtime.findParkedTimeouts({ limit: 0 })).rejects.toThrow(InvalidArgumentError);
    });

    it('rearmTimeout clears a parked instance so the next sweep retries it', async () => {
      const instance = await parkBroken();

      const rearmed = await runtime.rearmTimeout(instance.uuid);

      expect(rearmed.timeoutRetry).toBeNull();
      expect(await runtime.findParkedTimeouts()).toEqual([]);
      brokenFails = false;
      const result = await runtime.processExpiredWorkflows();
      expect(result.processed).toBe(1);
      expect((await stored(instance.uuid)).currentState).toBe('done');
    });

    it('rearmTimeout leaves an instance without retry state untouched', async () => {
      const instance = await runtime.createInstance({ workflowName: 'healthy' });

      const result = await runtime.rearmTimeout(instance.uuid);

      expect(result.version).toBe(instance.version);
      expect((await stored(instance.uuid)).version).toBe(instance.version);
    });

    it('rearmTimeout throws for an unknown instance', async () => {
      await expect(runtime.rearmTimeout('00000000-0000-0000-0000-00000000dead')).rejects.toThrow(
        WorkflowInstanceNotFoundError,
      );
    });
  });
});

describe('recording a timeout failure after a concurrent change', () => {
  it('does not record it on an instance another operation updated in between', async () => {
    let now = new Date('2026-01-01T00:00:00Z').getTime();
    const persistence = createInMemoryPersistence();
    const definitionRegistry = new InMemoryDefinitionRegistry();
    definitionRegistry.register({
      name: 'broken',
      initialState: 'start',
      states: {
        start: {
          events: {
            expire: {
              targetState: 'done',
              commands: [{ name: 'boom' }],
              timeout: { afterMinutes: 1 },
            },
          },
        },
        done: {},
      },
    });
    const commandRegistry = new InMemoryCommandRegistry();
    commandRegistry.register('boom', {
      execute: async () => {
        throw new Error('js boom');
      },
    });
    const runtime = new WorkflowRuntime({
      definitionRegistry,
      commandRegistry,
      ...persistence,
      clock: { now: () => new Date(now) },
      timeoutRetry: { maxAttempts: 1 },
    });
    const instance = await runtime.createInstance({ workflowName: 'broken' });
    now += 5 * 60_000;

    // Between the failed attempt and recording it, another operation (e.g. a
    // migration that kept the state name and deadline) updates the row.
    const store = persistence.instanceStore;
    const originalLock = store.lockByUuid.bind(store);
    let locks = 0;
    vi.spyOn(store, 'lockByUuid').mockImplementation(async (uuid) => {
      locks++;
      if (locks === 2) {
        const raw = (await store.findByUuid(uuid))!;
        raw.version++;
        await store.update(raw);
      }
      return originalLock(uuid);
    });

    const result = await runtime.processExpiredWorkflows();

    expect(result.failed).toEqual([{ uuid: instance.uuid, error: 'js boom' }]);
    expect(result.parked).toEqual([]);
    expect((await store.findByUuid(instance.uuid))!.timeoutRetry).toBeNull();
  });
});
