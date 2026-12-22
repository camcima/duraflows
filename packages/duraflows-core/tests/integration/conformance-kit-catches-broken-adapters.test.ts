/**
 * Proves the conformance kits catch broken adapters: each kit is run against a
 * deliberately broken store, with its cases captured instead of registered, and
 * the case aimed at that defect must fail.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  runIdempotencyStoreConformance,
  runInstanceStoreConformance,
} from '../../src/testing/index.js';
import type {
  WorkflowExecutionResult,
  WorkflowIdempotencyRecord,
  WorkflowIdempotencyReservation,
  WorkflowIdempotencyStore,
} from '../../src/index.js';
import { WorkflowError } from '../../src/errors/index.js';
import {
  createInMemoryPersistence,
  InMemoryInstanceStore,
  InMemoryTransactionRunner,
  withTryLock,
  type SnapshotableStore,
} from '../helpers/in-memory-persistence.js';

type Case = (ctx: { skip: (note?: string) => never }) => Promise<void>;
const capture = vi.hoisted(() => ({ cases: null as Map<string, Case> | null }));

vi.mock('vitest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vitest')>();
  return {
    ...actual,
    describe: (name: string, fn: () => void) => (capture.cases ? fn() : actual.describe(name, fn)),
    it: (name: string, fn: Case) =>
      capture.cases ? capture.cases.set(name, fn) : actual.it(name, fn as never),
  };
});

function collect(register: () => void): Map<string, Case> {
  capture.cases = new Map();
  try {
    register();
    return capture.cases;
  } finally {
    capture.cases = null;
  }
}

const skip = (note?: string): never => {
  throw new Error(`unexpected skip: ${note}`);
};

/** Correct in every way except identity: the instance uuid is stored but never used to look a key up. */
class KeyOnlyIdempotencyStore implements WorkflowIdempotencyStore, SnapshotableStore {
  private records = new Map<string, WorkflowIdempotencyRecord>();
  constructor(private readonly isActive: () => boolean) {}

  private requireTransaction(): void {
    if (!this.isActive()) throw new WorkflowError('transaction required');
  }

  async find(_uuid: string, key: string): Promise<WorkflowIdempotencyRecord | null> {
    this.requireTransaction();
    return structuredClone(this.records.get(key) ?? null);
  }

  async reserve(input: WorkflowIdempotencyReservation): Promise<void> {
    this.requireTransaction();
    if (this.records.has(input.key)) throw new WorkflowError('reservation exists');
    this.records.set(input.key, { ...input, result: null, createdAt: new Date() });
  }

  async complete(_uuid: string, key: string, result: WorkflowExecutionResult): Promise<void> {
    this.requireTransaction();
    const record = this.records.get(key);
    if (!record || record.result !== null)
      throw new WorkflowError('reservation missing or completed');
    record.result = structuredClone(result);
  }

  snapshot(): unknown {
    return structuredClone(this.records);
  }

  restore(snapshot: unknown): void {
    this.records = snapshot as Map<string, WorkflowIdempotencyRecord>;
  }
}

describe('conformance kits catch broken adapters', () => {
  it('idempotency kit fails an adapter that looks keys up without the instance', async () => {
    const cases = collect(() =>
      runIdempotencyStoreConformance('key-only lookup', {
        setup: async () => {
          const store = new KeyOnlyIdempotencyStore((): boolean => transactionRunner.isActive());
          const transactionRunner = new InMemoryTransactionRunner([store]);
          const withInstanceLock = <T>(work: () => Promise<T>) =>
            transactionRunner.runInTransaction(work);
          return {
            store,
            transactionRunner,
            instanceUuid: 'a',
            withInstanceLock,
            secondInstance: { instanceUuid: 'b', withInstanceLock },
            teardown: async () => {},
          };
        },
      }),
    );

    const scoping = cases.get(
      'scopes keys to their workflow instance (needs setup().secondInstance)',
    );
    expect(scoping).toBeDefined();
    await expect(scoping!({ skip })).rejects.toThrow();
    // The rest of the kit passes, so the scoping case is what catches the defect.
    for (const [name, run] of cases)
      if (run !== scoping) await expect(run({ skip }), name).resolves.toBeUndefined();
  });

  it('instance-store kit fails an adapter whose lockByUuid and findExpired work outside a transaction', async () => {
    const { transactionRunner } = createInMemoryPersistence();
    const cases = collect(() =>
      runInstanceStoreConformance('lock-free reads', {
        setup: async () => ({
          // Reports "always in a transaction", so it never refuses a lock-free call.
          store: withTryLock(new InMemoryInstanceStore(() => true)),
          transactionRunner,
          teardown: async () => {},
        }),
      }),
    );

    const locks = [
      cases.get('lockByUuid and findExpired require an active transaction'),
      cases.get(
        'tryLockByUuid, when implemented, requires a transaction and returns the instance or null',
      ),
    ];
    for (const lock of locks) {
      expect(lock).toBeDefined();
      await expect(lock!({ skip })).rejects.toThrow();
    }
    for (const [name, run] of cases)
      if (!locks.includes(run)) await expect(run({ skip }), name).resolves.toBeUndefined();
  });

  it('instance-store kit fails an adapter whose findExpired returns fewer due rows than the limit', async () => {
    const { transactionRunner } = createInMemoryPersistence();
    const cases = collect(() =>
      runInstanceStoreConformance('off-by-one findExpired limit', {
        setup: async () => {
          const store = new InMemoryInstanceStore((): boolean => transactionRunner.isActive());
          const findExpired = store.findExpired.bind(store);
          store.findExpired = (limit, now, options) => findExpired(limit - 1, now, options);
          return { store: withTryLock(store), transactionRunner, teardown: async () => {} };
        },
      }),
    );

    const limit = cases.get('findExpired respects limit');
    expect(limit).toBeDefined();
    await expect(limit!({ skip })).rejects.toThrow();
    for (const [name, run] of cases)
      if (run !== limit) await expect(run({ skip }), name).resolves.toBeUndefined();
  });
});
