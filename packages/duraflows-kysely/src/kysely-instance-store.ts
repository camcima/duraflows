import type { Kysely, Selectable } from 'kysely';
import type {
  WorkflowInstanceStore,
  WorkflowInstance,
  WorkflowTimeoutRetry,
} from '@duraflows/core';
import { ConcurrentModificationError, WorkflowError } from '@duraflows/core';
import type {
  WorkflowDatabase,
  WorkflowDatabaseWithExecutions,
  WorkflowInstancesTable,
} from './kysely-database.js';
import { KyselyTransactionContext } from './kysely-transaction-context.js';

/** The four timeout-retry column values for `retry` (`null` ⇒ never failed). */
function timeoutRetryColumns(retry: WorkflowTimeoutRetry | null) {
  return {
    timeout_attempts: retry?.attempts ?? 0,
    timeout_retry_at: retry?.retryAt ?? null,
    timeout_last_error: retry?.lastError ?? null,
    timeout_parked_at: retry?.parkedAt ?? null,
  };
}

export class KyselyWorkflowInstanceStore implements WorkflowInstanceStore {
  constructor(private readonly db: Kysely<WorkflowDatabase>) {}

  private getExecutor() {
    return KyselyTransactionContext.getTransaction(this.db) ?? this.db;
  }

  async create(instance: WorkflowInstance): Promise<void> {
    const executor = this.getExecutor();
    await executor
      .insertInto('workflow_instances')
      .values({
        uuid: instance.uuid,
        workflow_name: instance.workflowName,
        current_state: instance.currentState,
        version: instance.version,
        definition_version: instance.definitionVersion,
        expires_at: instance.expiresAt,
        last_transition_at: instance.lastTransitionAt,
        context_json: JSON.stringify(instance.context),
        metadata_json: JSON.stringify(instance.metadata),
        created_at: instance.createdAt,
        updated_at: instance.updatedAt,
        ...timeoutRetryColumns(instance.timeoutRetry),
      })
      .execute();
  }

  async findByUuid(uuid: string): Promise<WorkflowInstance | null> {
    const executor = this.getExecutor();
    const row = await executor
      .selectFrom('workflow_instances')
      .selectAll()
      .where('uuid', '=', uuid)
      .executeTakeFirst();

    if (!row) return null;
    return this.mapRow(row);
  }

  async lockByUuid(uuid: string): Promise<WorkflowInstance | null> {
    return this.selectForUpdate(uuid, 'lockByUuid', false);
  }

  async tryLockByUuid(uuid: string): Promise<WorkflowInstance | null> {
    return this.selectForUpdate(uuid, 'tryLockByUuid', true);
  }

  private async selectForUpdate(
    uuid: string,
    method: string,
    skipLocked: boolean,
  ): Promise<WorkflowInstance | null> {
    const trx = KyselyTransactionContext.getTransaction(this.db);
    if (!trx) {
      throw new WorkflowError(`${method} requires an active transaction`);
    }
    const query = trx
      .selectFrom('workflow_instances')
      .selectAll()
      .where('uuid', '=', uuid)
      .forUpdate();
    const row = await (skipLocked ? query.skipLocked() : query).executeTakeFirst();

    if (!row) return null;
    return this.mapRow(row);
  }

  async update(instance: WorkflowInstance): Promise<void> {
    const executor = this.getExecutor();
    const expectedVersion = instance.version - 1;
    const result = await executor
      .updateTable('workflow_instances')
      .set({
        current_state: instance.currentState,
        version: instance.version,
        definition_version: instance.definitionVersion,
        expires_at: instance.expiresAt,
        last_transition_at: instance.lastTransitionAt,
        context_json: JSON.stringify(instance.context),
        updated_at: instance.updatedAt,
        ...timeoutRetryColumns(instance.timeoutRetry),
      })
      .where('uuid', '=', instance.uuid)
      .where('version', '=', expectedVersion)
      .execute();

    const numUpdatedRows = result[0]?.numUpdatedRows ?? BigInt(0);
    if (numUpdatedRows === BigInt(0)) {
      throw new ConcurrentModificationError(instance.uuid, expectedVersion);
    }
  }

  async findExpired(
    limit: number,
    now: Date,
    options?: { excludeActiveExecutions?: boolean },
  ): Promise<WorkflowInstance[]> {
    const trx = KyselyTransactionContext.getTransaction(this.db);
    if (!trx) {
      throw new WorkflowError('findExpired requires an active transaction');
    }
    let query = (trx as unknown as Kysely<WorkflowDatabaseWithExecutions>)
      .selectFrom('workflow_instances')
      .selectAll()
      .where('expires_at', 'is not', null)
      .where('expires_at', '<', now)
      .where('timeout_parked_at', 'is', null)
      .where((eb) => eb.or([eb('timeout_retry_at', 'is', null), eb('timeout_retry_at', '<', now)]))
      // Redundant (every due row already satisfies it); it gives the planner a
      // range condition so workflow_instances_timeout_due_idx is range-scanned
      // instead of walked in order with every entry filtered against the heap.
      .where((eb) => eb(eb.fn.coalesce('timeout_retry_at', 'expires_at'), '<', now))
      .orderBy((eb) => eb.fn.coalesce('timeout_retry_at', 'expires_at'));
    if (options?.excludeActiveExecutions)
      query = query.where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('workflow_executions')
              .select('uuid')
              .whereRef(
                'workflow_executions.workflow_instance_uuid',
                '=',
                'workflow_instances.uuid',
              )
              .where('status', 'in', ['pending', 'running', 'parked']),
          ),
        ),
      );
    const rows = await query.forUpdate().skipLocked().limit(limit).execute();

    return rows.map((row) => this.mapRow(row));
  }

  async findParkedTimeouts(options: {
    limit: number;
    workflowName?: string;
  }): Promise<WorkflowInstance[]> {
    let query = this.getExecutor()
      .selectFrom('workflow_instances')
      .selectAll()
      .where('timeout_parked_at', 'is not', null);
    if (options.workflowName !== undefined) {
      query = query.where('workflow_name', '=', options.workflowName);
    }
    const rows = await query
      .orderBy('timeout_parked_at')
      .orderBy('uuid')
      .limit(options.limit)
      .execute();
    return rows.map((row) => this.mapRow(row));
  }

  async countInstances(options: {
    workflowName: string;
    definitionVersion: number;
    excludeStates: readonly string[];
  }): Promise<number> {
    let query = this.getExecutor()
      .selectFrom('workflow_instances')
      .select((eb) => eb.fn.countAll<number | string | bigint>().as('count'))
      .where('workflow_name', '=', options.workflowName)
      .where('definition_version', '=', options.definitionVersion);
    // Kysely rejects `not in ()`; an empty list excludes nothing anyway.
    if (options.excludeStates.length > 0) {
      query = query.where('current_state', 'not in', [...options.excludeStates]);
    }
    const row = await query.executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  async findInstanceUuids(options: {
    workflowName: string;
    definitionVersion: number;
    limit: number;
    afterUuid?: string;
    states?: readonly string[];
    excludeStates?: readonly string[];
  }): Promise<string[]> {
    if (options.states !== undefined && options.states.length === 0) {
      return [];
    }
    let query = this.getExecutor()
      .selectFrom('workflow_instances')
      .select('uuid')
      .where('workflow_name', '=', options.workflowName)
      .where('definition_version', '=', options.definitionVersion);
    if (options.afterUuid !== undefined) {
      query = query.where('uuid', '>', options.afterUuid);
    }
    if (options.states !== undefined) {
      query = query.where('current_state', 'in', [...options.states]);
    }
    if (options.excludeStates !== undefined && options.excludeStates.length > 0) {
      query = query.where('current_state', 'not in', [...options.excludeStates]);
    }
    const rows = await query.orderBy('uuid').limit(options.limit).execute();
    return rows.map((row) => row.uuid);
  }

  private mapRow(row: Selectable<WorkflowInstancesTable>): WorkflowInstance {
    return {
      uuid: row.uuid,
      workflowName: row.workflow_name,
      currentState: row.current_state,
      version: row.version,
      definitionVersion: row.definition_version ?? null,
      expiresAt: row.expires_at,
      timeoutRetry:
        row.timeout_attempts > 0
          ? {
              attempts: row.timeout_attempts,
              lastError: row.timeout_last_error ?? '',
              retryAt: row.timeout_retry_at,
              parkedAt: row.timeout_parked_at,
            }
          : null,
      lastTransitionAt: row.last_transition_at,
      context: row.context_json,
      metadata: row.metadata_json,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
