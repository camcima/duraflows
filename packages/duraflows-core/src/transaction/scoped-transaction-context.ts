import { AsyncLocalStorage } from 'node:async_hooks';
import { WorkflowError } from '../errors/index.js';

/** A callback queued by `WorkflowTransactionRunner.afterCommit`. */
export type AfterCommitCallback = () => Promise<void>;

/**
 * One level of an active transaction: its root (BEGIN … COMMIT) or a savepoint
 * nested inside it. A nested scope hands its callbacks to its parent on
 * `RELEASE SAVEPOINT` and drops them on `ROLLBACK TO SAVEPOINT`; whoever
 * created the root runs them once the transaction's changes are durable.
 */
export interface TransactionScope<C> {
  /** The connection every statement of this transaction runs on. */
  readonly connection: C;
  /** Callbacks to run once this scope's changes are committed. */
  readonly callbacks: AfterCommitCallback[];
  /** Shared by every scope of one transaction; numbers its savepoints. */
  readonly root: { nextSavepointId: number };
  /** The scope this savepoint is nested in; absent on a root. */
  readonly parent?: TransactionScope<C>;
  /**
   * Set once this scope has ended. AsyncLocalStorage carries a scope into
   * timers and promises that outlive it, so a store alone proves nothing.
   */
  closed?: boolean;
}

/** Whether a scope enclosing `scope` has ended, taking `scope`'s savepoint with it. */
function isOrphaned(scope: TransactionScope<unknown>): boolean {
  for (let outer = scope.parent; outer; outer = outer.parent) {
    if (outer.closed) return true;
  }
  return false;
}

function orphanedError(): WorkflowError {
  return new WorkflowError(
    'A nested transaction outlived its transaction, which has already committed or rolled back; await every workflow call made inside a transaction',
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Runs queued after-commit callbacks in order, each awaited. A callback that
 * throws is logged and skipped, so the rest still run and an operation whose
 * transaction already committed is never reported as failed. Callbacks
 * appended to `callbacks` while it runs are run too, in order.
 */
export async function runAfterCommitCallbacks(
  callbacks: readonly AfterCommitCallback[],
): Promise<void> {
  for (const callback of callbacks) {
    try {
      await callback();
    } catch (error) {
      console.warn(`[duraflows] afterCommit callback failed: ${errorMessage(error)}`);
    }
  }
}

/**
 * AsyncLocalStorage of transaction scopes, keyed by owner. `K` is the object
 * a context belongs to (a pg `Pool`, a Kysely instance), so transactions on
 * different databases never see each other; `C` is the connection type.
 *
 * Adapters use it to implement `WorkflowTransactionRunner`: open a root with
 * `createRoot` + `run`, nest with `runInSavepoint`, queue with `afterCommit`,
 * `close` the root before COMMIT or ROLLBACK, and flush its callbacks with
 * `runAfterCommitCallbacks` after COMMIT.
 */
export class ScopedTransactionContext<K extends object, C> {
  private readonly storages = new WeakMap<K, AsyncLocalStorage<TransactionScope<C>>>();

  /**
   * The innermost scope still open for `owner` on the current async context.
   * Detached work that outlived its transaction sees none, so it starts its
   * own. Throws `WorkflowError` inside a savepoint that was still running when
   * its transaction ended: part of that work is already decided, and running
   * the rest elsewhere would split it.
   */
  current(owner: K): TransactionScope<C> | undefined {
    let scope = this.storages.get(owner)?.getStore();
    while (scope?.closed) scope = scope.parent;
    if (scope && isOrphaned(scope)) throw orphanedError();
    return scope;
  }

  /** A fresh root scope for a transaction on `connection`. */
  createRoot(connection: C): TransactionScope<C> {
    return { connection, callbacks: [], root: { nextSavepointId: 1 } };
  }

  /** Ends `scope`: work still running on its async context can no longer join it. */
  close(scope: TransactionScope<C>): void {
    scope.closed = true;
  }

  /** Runs `callback` with `scope` as the active scope for `owner`. */
  run<T>(owner: K, scope: TransactionScope<C>, callback: () => T): T {
    return this.storageFor(owner).run(scope, callback);
  }

  /** Queues `callback` on the innermost active scope for `owner`. */
  afterCommit(owner: K, callback: AfterCommitCallback): void {
    const scope = this.current(owner);
    if (!scope) {
      throw new WorkflowError('afterCommit requires an active transaction');
    }
    scope.callbacks.push(callback);
  }

  /**
   * Runs `callback` in a savepoint nested in `parent`. On success the savepoint
   * is released and its callbacks move to `parent`; on failure it is rolled
   * back (and released), its callbacks are dropped, and the error is rethrown.
   * A savepoint that cannot be released (a statement in it failed and the
   * callback swallowed the error) counts as failed, which leaves `parent` usable.
   * `execute` runs one SQL statement on `parent.connection`.
   */
  async runInSavepoint<T>(
    owner: K,
    parent: TransactionScope<C>,
    callback: () => Promise<T>,
    execute: (sql: string) => Promise<unknown>,
  ): Promise<T> {
    const savepoint = `duraflows_sp_${parent.root.nextSavepointId++}`;
    const child: TransactionScope<C> = {
      connection: parent.connection,
      callbacks: [],
      root: parent.root,
      parent,
    };

    await execute(`SAVEPOINT ${savepoint}`);
    let result: T;
    try {
      try {
        result = await this.run(owner, child, callback);
      } finally {
        this.close(child);
      }
      if (isOrphaned(child)) throw orphanedError();
      await execute(`RELEASE SAVEPOINT ${savepoint}`);
    } catch (error) {
      // The connection may already serve another transaction; leave it alone.
      if (isOrphaned(child)) throw error;
      try {
        await execute(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await execute(`RELEASE SAVEPOINT ${savepoint}`);
      } catch (rollbackError) {
        // Never mask the causative error with a rollback failure.
        console.warn(
          `[duraflows] ROLLBACK TO SAVEPOINT failed after nested transaction error: ${errorMessage(rollbackError)}`,
        );
      }
      throw error;
    }
    parent.callbacks.push(...child.callbacks);
    return result;
  }

  /**
   * Makes `connection` the active transaction for `owner` while `callback`
   * runs, for a transaction the caller owns (and commits) itself. Queued
   * callbacks run once `callback`'s promise resolves, still inside the seeded
   * scope: the caller's transaction is open (and may hold row locks), so a
   * duraflows call made from one of them joins that transaction as a
   * savepoint instead of waiting on it from a second connection. Callbacks
   * such a call queues are appended and drained in the same pass. Nothing
   * runs if `callback` rejects. The scope ends with the promise. A synchronous callback cannot be awaited, so
   * anything it queued is dropped with a warning.
   */
  runSeeded<T>(owner: K, connection: C, callback: () => T): T {
    const root = this.createRoot(connection);
    const result = this.run(owner, root, callback);
    if (isPromiseLike(result)) {
      return Promise.resolve(result)
        .then(async (value) => {
          await this.run(owner, root, () => runAfterCommitCallbacks(root.callbacks));
          return value;
        })
        .finally(() => this.close(root)) as unknown as T;
    }
    if (root.callbacks.length > 0) {
      console.warn(
        `[duraflows] ${root.callbacks.length} afterCommit callback(s) dropped: they were queued by a synchronous transaction callback, which cannot be awaited`,
      );
    }
    return result;
  }

  private storageFor(owner: K): AsyncLocalStorage<TransactionScope<C>> {
    let storage = this.storages.get(owner);
    if (!storage) {
      storage = new AsyncLocalStorage<TransactionScope<C>>();
      this.storages.set(owner, storage);
    }
    return storage;
  }
}
