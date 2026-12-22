import { describe, it, expect, vi } from 'vitest';
import { PgWorkflowHistoryStore } from '../../src/pg-history-store.js';
import { PgTransactionContext } from '../../src/pg-transaction-context.js';
import type { Pool, PoolClient } from 'pg';
import { WorkflowError, type WorkflowHistoryRecord } from '@duraflows/core';

function createMockPool(queryResult = { rows: [] as Record<string, unknown>[] }) {
  return {
    query: vi.fn().mockResolvedValue(queryResult),
  } as unknown as Pool;
}

function createMockClient(queryResult = { rows: [] as Record<string, unknown>[] }) {
  return {
    query: vi.fn().mockResolvedValue(queryResult),
    release: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as PoolClient;
}

const sampleEntry: WorkflowHistoryRecord = {
  workflowInstanceUuid: 'inst-uuid',
  fromState: 'pending',
  eventName: 'Approve',
  toState: 'approved',
  outcome: 'success',
  errorMessage: undefined,
  commandResultsJson: [{ ok: true, code: 'DONE' }],
  triggerMetadata: { source: 'user', actor: 'actor-uuid' },
};

const sampleRow = {
  uuid: 'history-uuid',
  workflow_instance_uuid: 'inst-uuid',
  from_state: 'pending',
  event_name: 'Approve',
  to_state: 'approved',
  outcome: 'success',
  error_message: null,
  command_results_json: [{ ok: true, code: 'DONE' }],
  trigger_metadata_json: { source: 'user', actor: 'actor-uuid' },
  definition_version: null,
  created_at: '2026-01-01T12:00:00.000Z',
};

describe('PgWorkflowHistoryStore', () => {
  describe('append()', () => {
    it('inserts a history record and returns the generated UUID', async () => {
      const pool = createMockPool({ rows: [{ uuid: 'new-uuid' }] });
      const store = new PgWorkflowHistoryStore(pool);

      const uuid = await store.append(sampleEntry);

      expect(uuid).toBe('new-uuid');
      expect(pool.query).toHaveBeenCalledOnce();
      const [sql, params] = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(sql).toContain('INSERT INTO workflow_history');
      expect(sql).toContain('definition_version');
      expect(params[0]).toBe('inst-uuid');
      expect(params[4]).toBe('success');
      // commandResultsJson should be JSON-stringified
      expect(params[7]).toBe(JSON.stringify([{ ok: true, code: 'DONE' }]));
      expect(params[9]).toBeNull(); // definitionVersion defaults to null when absent
    });

    it('passes the definitionVersion when provided', async () => {
      const pool = createMockPool({ rows: [{ uuid: 'new-uuid' }] });
      const store = new PgWorkflowHistoryStore(pool);

      await store.append({ ...sampleEntry, definitionVersion: 7 });

      const params = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0][1];
      expect(params[9]).toBe(7);
    });

    it('passes null for optional fields when undefined', async () => {
      const pool = createMockPool({ rows: [{ uuid: 'uuid' }] });
      const store = new PgWorkflowHistoryStore(pool);

      const entry: WorkflowHistoryRecord = {
        ...sampleEntry,
        errorMessage: undefined,
        triggerMetadata: undefined,
      };

      await store.append(entry);
      const params = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0][1];
      expect(params[5]).toBeNull(); // errorMessage
      expect(params[8]).toBe('{}'); // triggerMetadata defaults to empty object
    });

    it('uses transaction client when available', async () => {
      const pool = createMockPool();
      const txClient = createMockClient({ rows: [{ uuid: 'tx-uuid' }] });
      const store = new PgWorkflowHistoryStore(pool);

      const uuid = await PgTransactionContext.run(pool, txClient, () => store.append(sampleEntry));

      expect(uuid).toBe('tx-uuid');
      expect(txClient.query).toHaveBeenCalledOnce();
      expect(pool.query).not.toHaveBeenCalled();
    });

    it('inserts rejected_by for guard-rejected outcome', async () => {
      const pool = createMockPool({ rows: [{ uuid: 'rejected-uuid' }] });
      const store = new PgWorkflowHistoryStore(pool);

      const uuid = await store.append({
        ...sampleEntry,
        outcome: 'guard-rejected',
        rejectedBy: 'isVerified',
        commandResultsJson: [],
      });

      expect(uuid).toBe('rejected-uuid');
      expect(pool.query).toHaveBeenCalledOnce();
      const [sql, params] = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(sql).toContain('rejected_by');
      expect(params[4]).toBe('guard-rejected');
      expect(params[6]).toBe('isVerified');
      expect(params[7]).toBe('[]'); // commandResultsJson serialized
    });

    it('passes null for rejected_by on success rows', async () => {
      const pool = createMockPool({ rows: [{ uuid: 'ok-uuid' }] });
      const store = new PgWorkflowHistoryStore(pool);

      await store.append({ ...sampleEntry, outcome: 'success' });

      const params = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0][1];
      expect(params[4]).toBe('success');
      expect(params[6]).toBeNull();
    });

    it('throws WorkflowError when the INSERT returns no row', async () => {
      const pool = createMockPool({ rows: [] });
      const store = new PgWorkflowHistoryStore(pool);

      await expect(store.append(sampleEntry)).rejects.toThrow(WorkflowError);
      await expect(store.append(sampleEntry)).rejects.toThrow(/RETURNING uuid returned no row/);
    });

    it('throws WorkflowError when the returned row carries no uuid', async () => {
      const pool = createMockPool({ rows: [{}] });
      const store = new PgWorkflowHistoryStore(pool);

      await expect(store.append(sampleEntry)).rejects.toThrow(/RETURNING uuid returned no row/);
    });
  });

  describe('findByInstanceUuid()', () => {
    it('returns mapped records with default pagination', async () => {
      const pool = createMockPool({ rows: [sampleRow] });
      const store = new PgWorkflowHistoryStore(pool);

      const records = await store.findByInstanceUuid('inst-uuid');

      expect(records).toHaveLength(1);
      expect(records[0].workflowInstanceUuid).toBe('inst-uuid');
      expect(records[0].fromState).toBe('pending');
      expect(records[0].eventName).toBe('Approve');
      expect(records[0].outcome).toBe('success');
      expect(records[0].createdAt).toEqual(new Date('2026-01-01T12:00:00.000Z'));

      const params = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0][1];
      expect(params[1]).toBe(50); // default limit
      expect(params[2]).toBe(0); // default offset
    });

    it('uses custom limit and offset', async () => {
      const pool = createMockPool({ rows: [] });
      const store = new PgWorkflowHistoryStore(pool);

      await store.findByInstanceUuid('id', { limit: 10, offset: 20 });

      const params = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0][1];
      expect(params[1]).toBe(10);
      expect(params[2]).toBe(20);
    });

    it('returns empty array when no records found', async () => {
      const pool = createMockPool({ rows: [] });
      const store = new PgWorkflowHistoryStore(pool);

      const records = await store.findByInstanceUuid('unknown');
      expect(records).toEqual([]);
    });

    it('maps rejected_by from a guard-rejected row', async () => {
      const pool = createMockPool({
        rows: [
          {
            ...sampleRow,
            outcome: 'guard-rejected',
            rejected_by: 'isVerified',
            command_results_json: [],
          },
        ],
      });
      const store = new PgWorkflowHistoryStore(pool);

      const records = await store.findByInstanceUuid('inst-uuid');

      expect(records).toHaveLength(1);
      expect(records[0].outcome).toBe('guard-rejected');
      expect(records[0].rejectedBy).toBe('isVerified');
      expect(records[0].commandResultsJson).toEqual([]);
    });

    it('maps rejected_by as undefined when row.rejected_by is null', async () => {
      const pool = createMockPool({
        rows: [{ ...sampleRow, rejected_by: null }],
      });
      const store = new PgWorkflowHistoryStore(pool);

      const records = await store.findByInstanceUuid('inst-uuid');

      expect(records[0].rejectedBy).toBeUndefined();
    });

    it('maps definition_version as undefined when the column is null (legacy row)', async () => {
      const pool = createMockPool({
        rows: [{ ...sampleRow, definition_version: null }],
      });
      const store = new PgWorkflowHistoryStore(pool);

      const records = await store.findByInstanceUuid('inst-uuid');

      expect(records[0].definitionVersion).toBeUndefined();
    });

    it('maps a non-null definition_version', async () => {
      const pool = createMockPool({
        rows: [{ ...sampleRow, definition_version: 6 }],
      });
      const store = new PgWorkflowHistoryStore(pool);

      const records = await store.findByInstanceUuid('inst-uuid');

      expect(records[0].definitionVersion).toBe(6);
    });

    it('maps created_at into a Date instance', async () => {
      const pool = createMockPool({
        rows: [{ ...sampleRow, created_at: '2026-03-15T08:30:00.000Z' }],
      });
      const store = new PgWorkflowHistoryStore(pool);

      const records = await store.findByInstanceUuid('inst-uuid');

      expect(records[0].createdAt).toBeInstanceOf(Date);
      expect(records[0].createdAt).toEqual(new Date('2026-03-15T08:30:00.000Z'));
    });

    it('maps error_message as undefined (not null) when the column is null', async () => {
      // Defends WorkflowHistoryRecord.errorMessage type (string | undefined) against
      // a Postgres NULL leaking through as JS `null`.
      const pool = createMockPool({
        rows: [{ ...sampleRow, error_message: null }],
      });
      const store = new PgWorkflowHistoryStore(pool);

      const records = await store.findByInstanceUuid('inst-uuid');

      expect(records[0].errorMessage).toBeUndefined();
      expect(records[0].errorMessage).not.toBeNull();
    });
  });
});
