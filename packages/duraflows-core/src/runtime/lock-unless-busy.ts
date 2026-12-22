import type { WorkflowInstance } from '../types/runtime.js';
import type { WorkflowInstanceStore } from '../types/persistence.js';

/**
 * Locks an instance for batch work. Resolves to `null` when it is gone or, with
 * a store that can tell, when another transaction holds it: the next batch gets
 * it. A store without `tryLockByUuid` waits for the lock.
 */
export async function lockUnlessBusy(
  store: WorkflowInstanceStore,
  uuid: string,
): Promise<WorkflowInstance | null> {
  return store.tryLockByUuid ? store.tryLockByUuid(uuid) : store.lockByUuid(uuid);
}
