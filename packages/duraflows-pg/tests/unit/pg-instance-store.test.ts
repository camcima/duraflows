import { describe, it, expect, vi } from 'vitest';
import { PgWorkflowInstanceStore } from '../../src/pg-instance-store.js';
import { PgTransactionContext } from '../../src/pg-transaction-context.js';
import { ConcurrentModificationError, WorkflowError } from '@duraflows/core';
import type { Pool, PoolClient } from 'pg';
import type { WorkflowInstance } from '@duraflows/core';

function createMockPool(queryResult = { rows: [] as Record<string, unknown>[], rowCount: 0 }) {
  return {
    query: vi.fn().mockResolvedValue(queryResult),
  } as unknown as Pool;
}

function createMockClient(queryResult = { rows: [] as Record<string, unknown>[], rowCount: 0 }) {
  return {
    query: vi.fn().mockResolvedValue(queryResult),
    release: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as PoolClient;
}

const now = new Date('2026-01-15T12:00:00.000Z');

const sampleInstance: WorkflowInstance = {
  uuid: 'inst-uuid',
  workflowName: 'order',
  currentState: 'pending',
  version: 0,
  definitionVersion: null,
  expiresAt: null,
  timeoutRetry: null,
  lastTransitionAt: now,
  context: { status: 'new' },
  metadata: { orderId: 'ORD-1' },
  createdAt: now,
  updatedAt: now,
};

const sampleRow = {
  uuid: 'inst-uuid',
  workflow_name: 'order',
  current_state: 'pending',
  version: 0,
  definition_version: null,
  expires_at: null,
  last_transition_at: now.toISOString(),
  context_json: { status: 'new' },
  metadata_json: { orderId: 'ORD-1' },
  created_at: now.toISOString(),
  updated_at: now.toISOString(),
};

describe('PgWorkflowInstanceStore', () => {
  describe('create()', () => {
    it('inserts an instance with correct parameters', async () => {
      const pool = createMockPool();
      const store = new PgWorkflowInstanceStore(pool);

      await store.create(sampleInstance);

      expect(pool.query).toHaveBeenCalledOnce();
      const [sql, params] = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(sql).toContain('INSERT INTO workflow_instances');
      expect(sql).toContain('definition_version');
      expect(params[0]).toBe('inst-uuid');
      expect(params[1]).toBe('order');
      expect(params[2]).toBe('pending');
      expect(params[6]).toBe(JSON.stringify({ status: 'new' }));
      expect(params[7]).toBe(JSON.stringify({ orderId: 'ORD-1' }));
      expect(params[10]).toBeNull(); // definitionVersion
    });

    it('inserts a non-null definitionVersion', async () => {
      const pool = createMockPool();
      const store = new PgWorkflowInstanceStore(pool);

      await store.create({ ...sampleInstance, definitionVersion: 3 });

      const params = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0][1];
      expect(params[10]).toBe(3);
    });
  });

  describe('findByUuid()', () => {
    it('returns mapped instance when found', async () => {
      const pool = createMockPool({ rows: [sampleRow], rowCount: 1 });
      const store = new PgWorkflowInstanceStore(pool);

      const result = await store.findByUuid('inst-uuid');

      expect(result).not.toBeNull();
      expect(result!.uuid).toBe('inst-uuid');
      expect(result!.workflowName).toBe('order');
      expect(result!.currentState).toBe('pending');
      expect(result!.version).toBe(0);
      expect(result!.expiresAt).toBeNull();
      expect(result!.context).toEqual({ status: 'new' });
      expect(result!.metadata).toEqual({ orderId: 'ORD-1' });
      expect(result!.createdAt).toBeInstanceOf(Date);
    });

    it('returns null when not found', async () => {
      const pool = createMockPool({ rows: [], rowCount: 0 });
      const store = new PgWorkflowInstanceStore(pool);

      const result = await store.findByUuid('missing');
      expect(result).toBeNull();
    });

    it('maps non-null expiresAt correctly', async () => {
      const expiresAt = '2026-02-01T00:00:00.000Z';
      const pool = createMockPool({
        rows: [{ ...sampleRow, expires_at: expiresAt }],
        rowCount: 1,
      });
      const store = new PgWorkflowInstanceStore(pool);

      const result = await store.findByUuid('inst-uuid');
      expect(result!.expiresAt).toBeInstanceOf(Date);
      expect(result!.expiresAt!.toISOString()).toBe(expiresAt);
    });
  });

  describe('tryLockByUuid()', () => {
    it('throws when called outside a transaction', async () => {
      const store = new PgWorkflowInstanceStore(createMockPool());

      await expect(store.tryLockByUuid('uuid')).rejects.toThrow(
        'tryLockByUuid requires an active transaction',
      );
    });

    it('skips a locked row instead of waiting for it', async () => {
      const pool = createMockPool();
      const txClient = createMockClient({ rows: [sampleRow], rowCount: 1 });

      const result = await PgTransactionContext.run(pool, txClient, () =>
        new PgWorkflowInstanceStore(pool).tryLockByUuid('inst-uuid'),
      );

      expect(result!.uuid).toBe('inst-uuid');
      const sql = (txClient.query as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(sql).toContain('FOR UPDATE SKIP LOCKED');
    });
  });

  describe('lockByUuid()', () => {
    it('throws when called outside a transaction', async () => {
      const pool = createMockPool();
      const store = new PgWorkflowInstanceStore(pool);

      // WorkflowExceptionFilter is @Catch(WorkflowError), so a bare Error here
      // bypasses it entirely and surfaces as an unmapped 500 with no logging.
      await expect(store.lockByUuid('uuid')).rejects.toThrow(WorkflowError);
      await expect(store.lockByUuid('uuid')).rejects.toThrow(
        'lockByUuid requires an active transaction',
      );
    });

    it('returns instance when found within transaction', async () => {
      const pool = createMockPool();
      const txClient = createMockClient({ rows: [sampleRow], rowCount: 1 });
      const store = new PgWorkflowInstanceStore(pool);

      const result = await PgTransactionContext.run(pool, txClient, () =>
        store.lockByUuid('inst-uuid'),
      );

      expect(result).not.toBeNull();
      expect(result!.uuid).toBe('inst-uuid');
      const sql = (txClient.query as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(sql).toContain('FOR UPDATE');
    });

    it('returns null when not found within transaction', async () => {
      const pool = createMockPool();
      const txClient = createMockClient({ rows: [], rowCount: 0 });
      const store = new PgWorkflowInstanceStore(pool);

      const result = await PgTransactionContext.run(pool, txClient, () =>
        store.lockByUuid('missing'),
      );

      expect(result).toBeNull();
    });
  });

  describe('update()', () => {
    it('updates with optimistic locking (version check)', async () => {
      const pool = createMockPool({ rows: [], rowCount: 1 }); // 1 row affected
      const store = new PgWorkflowInstanceStore(pool);

      const updated = {
        ...sampleInstance,
        version: 1,
        currentState: 'approved',
        definitionVersion: 2,
      };
      await store.update(updated);

      const [sql, params] = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(sql).toContain('UPDATE workflow_instances');
      expect(sql).toContain('definition_version = $8');
      expect(sql).toContain('AND version = $13');
      expect(params[7]).toBe(2); // definitionVersion
      expect(params[12]).toBe(0); // expectedVersion = version - 1
    });

    it('throws WorkflowError on optimistic lock failure', async () => {
      const pool = createMockPool({ rows: [], rowCount: 0 }); // 0 rows affected
      const store = new PgWorkflowInstanceStore(pool);

      const updated = { ...sampleInstance, version: 1 };
      await expect(store.update(updated)).rejects.toThrow(WorkflowError);
      await expect(store.update(updated)).rejects.toThrow(ConcurrentModificationError);
      await expect(store.update(updated)).rejects.toThrow('Optimistic locking failure');
    });

    it('does not include metadata_json in UPDATE statement (metadata is immutable)', async () => {
      const pool = createMockPool({ rows: [], rowCount: 1 });
      const store = new PgWorkflowInstanceStore(pool);

      const updated = { ...sampleInstance, version: 1, metadata: { tenant: 'bob' } };
      await store.update(updated);

      const [sql] = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(sql).not.toContain('metadata_json');
    });
  });

  describe('findExpired()', () => {
    it('excludes active executions before applying the timeout batch limit', async () => {
      const pool = createMockPool();
      const client = createMockClient({ rows: [], rowCount: 0 });
      const store = new PgWorkflowInstanceStore(pool);
      await PgTransactionContext.run(pool, client, () =>
        store.findExpired(1, now, { excludeActiveExecutions: true }),
      );
      const sql = (client.query as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
      expect(sql).toContain('NOT EXISTS');
      expect(sql).toContain('e.workflow_instance_uuid = workflow_instances.uuid');
      expect(sql.indexOf('workflow_executions')).toBeLessThan(sql.indexOf('LIMIT'));
    });

    it('throws when called outside a transaction', async () => {
      const pool = createMockPool();
      const store = new PgWorkflowInstanceStore(pool);

      await expect(store.findExpired(10, now)).rejects.toThrow(WorkflowError);
      await expect(store.findExpired(10, now)).rejects.toThrow(
        'findExpired requires an active transaction',
      );
    });

    it('returns expired instances within transaction', async () => {
      const pool = createMockPool();
      const txClient = createMockClient({ rows: [sampleRow], rowCount: 1 });
      const store = new PgWorkflowInstanceStore(pool);

      const results = await PgTransactionContext.run(pool, txClient, () =>
        store.findExpired(10, now),
      );

      expect(results).toHaveLength(1);
      expect(results[0].uuid).toBe('inst-uuid');

      const sql = (txClient.query as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(sql).toContain('FOR UPDATE SKIP LOCKED');
      expect(sql).toContain('LIMIT $1');
      expect(sql).not.toContain('workflow_executions');
    });
  });

  describe('timeout retry columns', () => {
    const retrying = { attempts: 2, lastError: 'boom', retryAt: now, parkedAt: null };

    it('create writes the four timeout retry columns', async () => {
      const pool = createMockPool();
      const store = new PgWorkflowInstanceStore(pool);

      await store.create({ ...sampleInstance, timeoutRetry: retrying });

      const [sql, params] = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(sql).toContain(
        'timeout_attempts, timeout_retry_at, timeout_last_error, timeout_parked_at',
      );
      expect(params.slice(11)).toEqual([2, now, 'boom', null]);
    });

    it("create writes 'never failed' for a null timeoutRetry", async () => {
      const pool = createMockPool();
      const store = new PgWorkflowInstanceStore(pool);

      await store.create(sampleInstance);

      const params = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0][1];
      expect(params.slice(11)).toEqual([0, null, null, null]);
    });

    it('update writes the four timeout retry columns before the version check', async () => {
      const pool = createMockPool({ rows: [], rowCount: 1 });
      const store = new PgWorkflowInstanceStore(pool);

      await store.update({ ...sampleInstance, version: 1, timeoutRetry: retrying });

      const [sql, params] = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(sql).toContain('timeout_attempts = $9');
      expect(sql).toContain('timeout_parked_at = $12');
      expect(sql).toContain('version = $13');
      expect(params.slice(8)).toEqual([2, now, 'boom', null, 0]);
    });

    it('findExpired filters parked and not-yet-due rows and orders by due time', async () => {
      const pool = createMockPool();
      const txClient = createMockClient();
      const store = new PgWorkflowInstanceStore(pool);

      await PgTransactionContext.run(pool, txClient, () => store.findExpired(10, now));

      const sql = (txClient.query as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(sql).toContain('timeout_parked_at IS NULL');
      expect(sql).toContain('(timeout_retry_at IS NULL OR timeout_retry_at < $2)');
      expect(sql).toContain('AND coalesce(timeout_retry_at, expires_at) < $2');
      expect(sql).toContain('ORDER BY coalesce(timeout_retry_at, expires_at)');
    });

    it('findParkedTimeouts reads without a transaction, unfiltered', async () => {
      const parkedRow = {
        ...sampleRow,
        timeout_attempts: 10,
        timeout_retry_at: null,
        timeout_last_error: 'broken',
        timeout_parked_at: now.toISOString(),
      };
      const pool = createMockPool({ rows: [parkedRow], rowCount: 1 });
      const store = new PgWorkflowInstanceStore(pool);

      const results = await store.findParkedTimeouts({ limit: 5 });

      const [sql, params] = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(sql).toContain('timeout_parked_at IS NOT NULL');
      expect(sql).toContain('ORDER BY timeout_parked_at, uuid');
      expect(params).toEqual([5, null]);
      expect(results[0].timeoutRetry).toEqual({
        attempts: 10,
        lastError: 'broken',
        retryAt: null,
        parkedAt: now,
      });
    });

    it('findParkedTimeouts filters by workflow name', async () => {
      const pool = createMockPool();
      const store = new PgWorkflowInstanceStore(pool);

      await store.findParkedTimeouts({ limit: 5, workflowName: 'order' });

      expect((pool.query as ReturnType<typeof vi.fn>).mock.calls[0][1]).toEqual([5, 'order']);
    });

    it('maps a retrying row, and a missing last error to an empty string', async () => {
      const row = {
        ...sampleRow,
        timeout_attempts: 1,
        timeout_retry_at: now.toISOString(),
        timeout_last_error: null,
        timeout_parked_at: null,
      };
      const pool = createMockPool({ rows: [row], rowCount: 1 });
      const store = new PgWorkflowInstanceStore(pool);

      const found = await store.findByUuid('inst-uuid');

      expect(found!.timeoutRetry).toEqual({
        attempts: 1,
        lastError: '',
        retryAt: now,
        parkedAt: null,
      });
    });

    it('maps a row without retry state to a null timeoutRetry', async () => {
      const pool = createMockPool({ rows: [{ ...sampleRow, timeout_attempts: 0 }], rowCount: 1 });
      const store = new PgWorkflowInstanceStore(pool);

      expect((await store.findByUuid('inst-uuid'))!.timeoutRetry).toBeNull();
    });
  });

  describe('countInstances()', () => {
    it('passes the filters and returns the integer count', async () => {
      const pool = createMockPool({ rows: [{ count: 7 }], rowCount: 1 });
      const store = new PgWorkflowInstanceStore(pool);

      const count = await store.countInstances({
        workflowName: 'order',
        definitionVersion: 2,
        excludeStates: ['done'],
      });

      const [sql, params] = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(sql).toContain('NOT (current_state = ANY($3::text[]))');
      expect(params).toEqual(['order', 2, ['done']]);
      expect(count).toBe(7);
    });
  });

  describe('findInstanceUuids()', () => {
    it('pages by uuid after the cursor', async () => {
      const pool = createMockPool({ rows: [{ uuid: 'u-1' }, { uuid: 'u-2' }], rowCount: 2 });
      const store = new PgWorkflowInstanceStore(pool);

      const uuids = await store.findInstanceUuids({
        workflowName: 'order',
        definitionVersion: 2,
        limit: 50,
        afterUuid: 'u-0',
      });

      const [sql, params] = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(sql).toContain('($3::uuid IS NULL OR uuid > $3::uuid)');
      expect(sql).toContain('ORDER BY uuid');
      expect(params).toEqual(['order', 2, 'u-0', 50, null, null]);
      expect(uuids).toEqual(['u-1', 'u-2']);
    });

    it('passes a null cursor on the first page', async () => {
      const pool = createMockPool({ rows: [], rowCount: 0 });
      const store = new PgWorkflowInstanceStore(pool);

      await store.findInstanceUuids({ workflowName: 'order', definitionVersion: 2, limit: 50 });

      expect((pool.query as ReturnType<typeof vi.fn>).mock.calls[0][1]).toEqual([
        'order',
        2,
        null,
        50,
        null,
        null,
      ]);
    });

    it('findInstanceUuids passes the state hints as text arrays', async () => {
      const pool = createMockPool({ rows: [], rowCount: 0 });
      const store = new PgWorkflowInstanceStore(pool);

      await store.findInstanceUuids({
        workflowName: 'order',
        definitionVersion: 2,
        limit: 50,
        states: ['open'],
        excludeStates: ['done', 'cancelled'],
      });

      const [sql, params] = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(sql).toContain('($5::text[] IS NULL OR current_state = ANY($5::text[]))');
      expect(sql).toContain('($6::text[] IS NULL OR NOT (current_state = ANY($6::text[])))');
      expect(params).toEqual(['order', 2, null, 50, ['open'], ['done', 'cancelled']]);
    });
  });
});
