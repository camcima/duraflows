import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  WorkflowRuntime,
  InMemoryDefinitionRegistry,
  InMemoryCommandRegistry,
  type WorkflowCommand,
  type WorkflowPersistenceProvider,
} from '../../src/index.js';

export interface TransactionCasesDatabase {
  providers: WorkflowPersistenceProvider;
  /** Runs SQL on the active workflow transaction's connection. */
  sqlInTransaction(sql: string): Promise<{ rows: unknown[] }>;
  /** Runs SQL on a connection outside every workflow transaction. */
  sqlOutside(sql: string): Promise<unknown>;
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Failure containment on real connections, shared by the two PostgreSQL adapters. */
export function runDatabaseTransactionCases(
  label: string,
  open: (options: { max: number }) => TransactionCasesDatabase,
): void {
  describe(`${label} transaction safety`, () => {
    const databases: TransactionCasesDatabase[] = [];
    afterEach(async () => {
      vi.restoreAllMocks();
      for (const database of databases.splice(0)) await database.close();
    });

    function fixture(
      commands: (
        db: TransactionCasesDatabase,
        runtime: () => WorkflowRuntime,
      ) => Record<string, WorkflowCommand>,
      max = 3,
    ) {
      const db = open({ max });
      databases.push(db);
      const definitionRegistry = new InMemoryDefinitionRegistry();
      const names = ['first', 'second'];
      definitionRegistry.register({
        name: 'transaction-safety',
        initialState: 'a',
        states: {
          a: {
            events: {
              go: { targetState: 'b', commands: names.map((name) => ({ name })) },
              transactional: {
                targetState: 'b',
                commands: names.map((name) => ({ name, transactional: true })),
              },
              other: { targetState: 'b', commands: [{ name: 'other' }] },
              expire: { targetState: 'b', timeout: { afterDays: 1 } },
            },
          },
          b: {},
        },
      });
      const commandRegistry = new InMemoryCommandRegistry();
      const ok: WorkflowCommand = { execute: () => ({ ok: true }) };
      const registered = { first: ok, second: ok, other: ok, ...commands(db, () => runtime) };
      for (const [name, command] of Object.entries(registered)) {
        commandRegistry.register(name, command);
      }
      const runtime: WorkflowRuntime = new WorkflowRuntime({
        ...db.providers,
        definitionRegistry,
        commandRegistry,
        clock: { now: () => new Date() },
      });
      return { runtime, db };
    }
    const create = async (runtime: WorkflowRuntime) =>
      (await runtime.createInstance({ workflowName: 'transaction-safety' })).uuid;
    const stateOf = async (runtime: WorkflowRuntime, uuid: string) =>
      (await runtime.getInstance(uuid))?.currentState;
    /** A write that survives only if the transaction level the command ran in was kept. */
    const mark = (uuid: string) =>
      `UPDATE workflow_instances SET metadata_json = '{"marked":true}' WHERE uuid = '${uuid}'`;
    const isMarked = async (runtime: WorkflowRuntime, uuid: string) =>
      (await runtime.getInstance(uuid))?.metadata.marked === true;

    const failures: Array<
      [string, (db: TransactionCasesDatabase, uuid: string) => Promise<unknown>]
    > = [
      [
        'a failed statement',
        async (db, uuid) => {
          await db.sqlInTransaction(mark(uuid));
          await db.sqlInTransaction('INSERT INTO missing_table VALUES (1)');
        },
      ],
      [
        'an exception after a write',
        async (db, uuid) => {
          await db.sqlInTransaction(mark(uuid));
          throw new Error('after a write');
        },
      ],
      // PostgreSQL has aborted the transaction even though the command never throws.
      [
        'a failed statement whose error it swallowed',
        (db) => db.sqlInTransaction('INSERT INTO missing_table VALUES (1)').catch(() => {}),
      ],
    ];
    describe.each(['synchronous', 'transactional durable'])('%s best-effort command', (path) => {
      it.each(failures)('loses only its own writes to %s', async (_label, fail) => {
        let uuid = '';
        const { runtime } = fixture((db) => ({
          first: {
            bestEffort: true,
            execute: async () => {
              await fail(db, uuid);
              return { ok: true };
            },
          },
        }));
        uuid = await create(runtime);
        if (path === 'synchronous') {
          const result = await runtime.triggerEvent({
            workflowInstanceUuid: uuid,
            eventName: 'go',
          });
          expect(result.commandResults).toMatchObject([
            { ok: false, code: 'BEST_EFFORT_THROWN' },
            { ok: true },
          ]);
        } else {
          await runtime.enqueueEvent({
            workflowInstanceUuid: uuid,
            eventName: 'transactional',
            idempotencyKey: 'k',
          });
          await runtime.processPendingExecutions();
          expect((await runtime.processPendingExecutions()).completed).toHaveLength(1);
        }
        expect(await stateOf(runtime, uuid)).toBe('b');
        expect(await isMarked(runtime, uuid)).toBe(false);
      });
    });

    it('keeps the writes of a best-effort command that returns ok: false', async () => {
      let uuid = '';
      const { runtime } = fixture((db) => ({
        first: {
          bestEffort: true,
          execute: async () => {
            await db.sqlInTransaction(mark(uuid));
            return { ok: false };
          },
        },
      }));
      uuid = await create(runtime);
      await runtime.triggerEvent({ workflowInstanceUuid: uuid, eventName: 'go' });
      expect(await isMarked(runtime, uuid)).toBe(true);
    });

    it('detached work that outlives its transaction runs in one of its own', async () => {
      let detached: Promise<string> | undefined;
      let startDetached!: () => void;
      const unrelatedIsRunning = new Promise<void>((resolve) => {
        startDetached = resolve;
      });
      const { runtime } = fixture(
        (_db, current) => ({
          first: {
            execute: () => {
              detached = unrelatedIsRunning.then(() => create(current()));
              return { ok: true };
            },
          },
          other: {
            execute: async () => {
              startDetached();
              await sleep(200); // Time for a call that wrongly joined this transaction to finish.
              throw new Error('unrelated failure');
            },
          },
        }),
        1, // One connection, so the unrelated transaction reuses the finished one's.
      );
      const first = await create(runtime);
      const second = await create(runtime);
      await runtime.triggerEvent({ workflowInstanceUuid: first, eventName: 'go' });
      await expect(
        runtime.triggerEvent({ workflowInstanceUuid: second, eventName: 'other' }),
      ).rejects.toThrow('unrelated failure');
      expect(await stateOf(runtime, await detached!)).toBe('a');
    });

    describe('with one instance locked by another transaction', () => {
      /** The result of `work`, or `'blocked'` if it seems to wait for the lock. */
      const whileLocked = async <T>(work: Promise<T>) =>
        Promise.race([work, sleep(1000).then(() => 'blocked' as const)]);
      const lock = async (db: TransactionCasesDatabase, uuid: string) => {
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        let held!: Promise<void>;
        await new Promise<void>((resolve, reject) => {
          held = db.providers.transactionRunner.runInTransaction(async () => {
            await db.providers.instanceStore.lockByUuid(uuid);
            resolve();
            await released;
          });
          held.catch(reject);
        });
        return async () => {
          release();
          await held;
        };
      };

      it('a timeout sweep leaves that instance for later and handles the others', async () => {
        const { runtime, db } = fixture(() => ({}));
        const busy = await create(runtime);
        const idle = await create(runtime);
        // Unlocked while the sweep scans, so that it lists both instances.
        await db.sqlOutside(
          `UPDATE workflow_instances SET expires_at = now() - interval '1 hour' WHERE uuid IN ('${busy}', '${idle}')`,
        );
        const store = db.providers.instanceStore;
        const findExpired = store.findExpired.bind(store);
        const due = await db.providers.transactionRunner.runInTransaction(() =>
          findExpired(100, new Date()),
        );
        expect(due.map((instance) => instance.uuid)).toEqual(expect.arrayContaining([busy, idle]));
        vi.spyOn(store, 'findExpired').mockResolvedValue(due);

        const release = await lock(db, busy);
        const sweep = runtime.processExpiredWorkflows();
        const result = await whileLocked(sweep);
        await release();
        await sweep;

        expect(result).toMatchObject({ failed: [] });
        expect(await stateOf(runtime, idle)).toBe('b');
        expect(await stateOf(runtime, busy)).toBe('a');
      });

      it('a durable worker skips that execution and handles the others', async () => {
        const { runtime, db } = fixture(() => ({}));
        const enqueue = async (uuid: string) =>
          (
            await runtime.enqueueEvent({
              workflowInstanceUuid: uuid,
              eventName: 'other',
              idempotencyKey: 'other',
            })
          ).uuid;
        const busy = await create(runtime);
        const busyExecution = await enqueue(busy);
        const idleExecution = await enqueue(await create(runtime));

        const release = await lock(db, busy);
        const batch = runtime.processPendingExecutions();
        const result = await whileLocked(batch);
        await release();
        await batch;

        expect(result).toMatchObject({ skipped: [busyExecution], completed: [idleExecution] });
      });
    });

    it('a connection lost while a command awaits other work rejects the call', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { runtime } = fixture((db) => ({
        first: {
          execute: async () => {
            const { rows } = await db.sqlInTransaction('SELECT pg_backend_pid() AS pid');
            const { pid } = rows[0] as { pid: number };
            await db.sqlOutside(`SELECT pg_terminate_backend(${pid})`);
            await sleep(200);
            return { ok: true };
          },
        },
      }));
      const uuid = await create(runtime);
      await expect(
        runtime.triggerEvent({ workflowInstanceUuid: uuid, eventName: 'go' }),
      ).rejects.toThrow();
      expect(await stateOf(runtime, uuid)).toBe('a');
      await runtime.triggerEvent({ workflowInstanceUuid: uuid, eventName: 'other' });
      expect(await stateOf(runtime, uuid)).toBe('b');
    });
  });
}
