import { describe, it, expect } from 'vitest';
import type {
  WorkflowIdempotencyStore,
  WorkflowTransactionRunner,
  WorkflowExecutionResult,
} from '../index.js';

/** An existing workflow instance and a helper that runs work in a transaction holding that instance's lock. */
export interface IdempotencyConformanceInstance {
  instanceUuid: string;
  withInstanceLock: <T>(work: () => Promise<T>) => Promise<T>;
}

export interface IdempotencyStoreConformanceHarness {
  /**
   * Fresh transactional store and an existing instance, with its lock held for store calls by withInstanceLock.
   *
   * `secondInstance` should be a different existing instance in the same store. It enables the case that proves
   * keys are scoped to their instance (an adapter that looks keys up without the instance fails it). It is
   * optional only for backward compatibility; when omitted, that case is reported as skipped.
   */
  setup(): Promise<
    IdempotencyConformanceInstance & {
      store: WorkflowIdempotencyStore;
      transactionRunner: WorkflowTransactionRunner;
      secondInstance?: IdempotencyConformanceInstance;
      teardown: () => Promise<void>;
    }
  >;
}

/** Shared contract tests; real multi-connection locking races must be tested separately. */
export function runIdempotencyStoreConformance(
  label: string,
  harness: IdempotencyStoreConformanceHarness,
): void {
  describe(`WorkflowIdempotencyStore conformance: ${label}`, () => {
    const result: WorkflowExecutionResult = {
      outcome: 'success',
      fromState: 'new',
      toState: 'done',
      commandResults: [{ ok: true }],
      historyUuid: 'history-1',
    };

    it('requires an active transaction for every operation', async () => {
      const h = await harness.setup();
      try {
        await expect(h.store.find(h.instanceUuid, 'key')).rejects.toThrow();
        await expect(
          h.store.reserve({
            workflowInstanceUuid: h.instanceUuid,
            key: 'key',
            eventName: 'Submit',
          }),
        ).rejects.toThrow();
        await expect(h.store.complete(h.instanceUuid, 'key', result)).rejects.toThrow();
      } finally {
        await h.teardown();
      }
    });

    it('round-trips a reservation and immutable completed JSON result', async () => {
      const h = await harness.setup();
      try {
        await h.withInstanceLock(async () => {
          expect(await h.store.find(h.instanceUuid, 'key')).toBeNull();
          await h.store.reserve({
            workflowInstanceUuid: h.instanceUuid,
            key: 'key',
            eventName: 'Submit',
            fingerprint: 'input',
          });
          expect(await h.store.find(h.instanceUuid, 'key')).toMatchObject({
            result: null,
            fingerprint: 'input',
            // oxlint-disable-next-line typescript/no-unsafe-assignment -- expect.any() is typed any; asymmetric matcher
            createdAt: expect.any(Date),
          });
          await h.store.complete(h.instanceUuid, 'key', result);
          expect((await h.store.find(h.instanceUuid, 'key'))!.result).toEqual(result);
          await expect(
            h.store.complete(h.instanceUuid, 'key', { ...result, toState: 'changed' }),
          ).rejects.toThrow();
          expect((await h.store.find(h.instanceUuid, 'key'))!.result).toEqual(result);
          await expect(h.store.complete(h.instanceUuid, 'missing', result)).rejects.toThrow();
        });
      } finally {
        await h.teardown();
      }
    });

    it('compares opaque keys exactly and round-trips an omitted fingerprint', async () => {
      const h = await harness.setup();
      try {
        await h.withInstanceLock(async () => {
          for (const key of ['Key', 'key', ' key', 'é', 'e\u0301']) {
            await h.store.reserve({
              workflowInstanceUuid: h.instanceUuid,
              key,
              eventName: 'Submit',
            });
            await h.store.complete(h.instanceUuid, key, result);
            const record = await h.store.find(h.instanceUuid, key);
            expect(record).toMatchObject({ key, result });
            expect(record!.fingerprint).toBeUndefined();
          }
        });
      } finally {
        await h.teardown();
      }
    });

    it('scopes keys to their workflow instance (needs setup().secondInstance)', async (ctx) => {
      const h = await harness.setup();
      try {
        const other = h.secondInstance;
        if (!other) {
          ctx.skip(
            'setup() returned no secondInstance, so idempotency key scoping was not checked',
          );
          return;
        }
        expect(other.instanceUuid).not.toBe(h.instanceUuid);
        const otherResult: WorkflowExecutionResult = {
          ...result,
          toState: 'other',
          historyUuid: 'history-2',
        };
        await h.withInstanceLock(async () => {
          await h.store.reserve({
            workflowInstanceUuid: h.instanceUuid,
            key: 'shared',
            eventName: 'Submit',
          });
          await other.withInstanceLock(async () => {
            // A key-only lookup or update would hit the first instance's reservation here.
            expect(await h.store.find(other.instanceUuid, 'shared')).toBeNull();
            await expect(
              h.store.complete(other.instanceUuid, 'shared', otherResult),
            ).rejects.toThrow();
            await h.store.reserve({
              workflowInstanceUuid: other.instanceUuid,
              key: 'shared',
              eventName: 'Other',
            });
            await h.store.complete(other.instanceUuid, 'shared', otherResult);
          });
          expect(await h.store.find(h.instanceUuid, 'shared')).toMatchObject({
            eventName: 'Submit',
            result: null,
          });
          await h.store.complete(h.instanceUuid, 'shared', result);
          expect(await h.store.find(h.instanceUuid, 'shared')).toMatchObject({
            workflowInstanceUuid: h.instanceUuid,
            eventName: 'Submit',
            result,
          });
        });
        await other.withInstanceLock(async () => {
          expect(await h.store.find(other.instanceUuid, 'shared')).toMatchObject({
            workflowInstanceUuid: other.instanceUuid,
            eventName: 'Other',
            result: otherResult,
          });
        });
      } finally {
        await h.teardown();
      }
    });

    it('rolls back completed receipts with the enclosing transaction', async () => {
      const h = await harness.setup();
      try {
        await expect(
          h.withInstanceLock(async () => {
            await h.store.reserve({
              workflowInstanceUuid: h.instanceUuid,
              key: 'key',
              eventName: 'Submit',
            });
            await h.store.complete(h.instanceUuid, 'key', result);
            throw new Error('rollback');
          }),
        ).rejects.toThrow('rollback');
        await h.withInstanceLock(async () => {
          expect(await h.store.find(h.instanceUuid, 'key')).toBeNull();
        });
      } finally {
        await h.teardown();
      }
    });

    it('isolates a failed nested reservation and never overwrites an existing one', async () => {
      const h = await harness.setup();
      try {
        await h.withInstanceLock(async () => {
          await h.store.reserve({
            workflowInstanceUuid: h.instanceUuid,
            key: 'key',
            eventName: 'Submit',
          });
          await expect(
            h.transactionRunner.runInTransaction(async () => {
              await h.store.reserve({
                workflowInstanceUuid: h.instanceUuid,
                key: 'key',
                eventName: 'Changed',
              });
            }),
          ).rejects.toThrow();
          expect((await h.store.find(h.instanceUuid, 'key'))!.eventName).toBe('Submit');
          await expect(
            h.transactionRunner.runInTransaction(async () => {
              await h.store.reserve({
                workflowInstanceUuid: h.instanceUuid,
                key: 'nested',
                eventName: 'Submit',
              });
              await h.store.complete(h.instanceUuid, 'nested', result);
              throw new Error('nested rollback');
            }),
          ).rejects.toThrow('nested rollback');
          expect(await h.store.find(h.instanceUuid, 'nested')).toBeNull();
          await h.store.complete(h.instanceUuid, 'key', result);
        });
      } finally {
        await h.teardown();
      }
    });
  });
}
