import { runDatabaseDurableCases } from '../../../duraflows-core/tests/helpers/database-durable-cases.js';
import { pgWorkflowProviders } from '@duraflows/pg';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Pool } from 'pg';
import type { WorkflowDefinition } from '@duraflows/core';
import {
  PgWorkflowInstanceStore,
  PgWorkflowHistoryStore,
  PgWorkflowDefinitionStore,
  PgTransactionRunner,
  PgWorkflowIdempotencyStore,
} from '@duraflows/pg';

// This suite proves that the shipped dbmate migration artifacts, applied
// in order against a real database, produce a schema the adapters can write
// to. `pg-adapter.integration.test.ts` and its kysely equivalent both bootstrap
// from `generateMigrationSql()` (the fresh-install path) — neither ever runs
// the incremental `ALTER TABLE` migrations in `sql/dbmate/`. Reading the files
// off disk (rather than pasting their SQL here) keeps this test honest as the
// migrations evolve: if a future migration file drifts from what the runtime
// needs, this test fails against the real artifact, not a copy of it.

const databaseUrl = process.env.DATABASE_URL;

const MIGRATION_FILENAMES = [
  '001_workflow_core.sql',
  '002_replace_trigger_with_metadata.sql',
  '003_event_guards.sql',
  '004_definition_versions.sql',
  '005_timeout_retries.sql',
  '006_definition_version_index.sql',
  '007_event_idempotency.sql',
  '008_durable_execution.sql',
];

const dbmateDir = fileURLToPath(new URL('../../sql/dbmate/', import.meta.url));

/**
 * Extracts the `-- migrate:up` half of a dbmate migration file. dbmate files
 * always have exactly one `-- migrate:up` marker followed by exactly one
 * `-- migrate:down` marker; only the SQL between them is applied here.
 */
function extractUpSql(filename: string): string {
  const raw = readFileSync(path.join(dbmateDir, filename), 'utf8');
  const upMarker = '-- migrate:up';
  const downMarker = '-- migrate:down';
  const upIndex = raw.indexOf(upMarker);
  const downIndex = raw.indexOf(downMarker);
  if (upIndex === -1 || downIndex === -1 || downIndex < upIndex) {
    throw new Error(`${filename}: expected both "${upMarker}" and "${downMarker}" markers`);
  }
  return raw.slice(upIndex + upMarker.length, downIndex);
}

/** Extracts the `-- migrate:down` half of a dbmate migration file. */
function extractDownSql(filename: string): string {
  const raw = readFileSync(path.join(dbmateDir, filename), 'utf8');
  const downMarker = '-- migrate:down';
  const downIndex = raw.indexOf(downMarker);
  if (downIndex === -1) {
    throw new Error(`${filename}: expected a "${downMarker}" marker`);
  }
  return raw.slice(downIndex + downMarker.length);
}

if (!databaseUrl && process.env.REQUIRE_INTEGRATION_DB === '1') {
  // Mirrors pg-adapter.integration.test.ts: CI sets REQUIRE_INTEGRATION_DB=1,
  // so a missing DATABASE_URL there means the database is unavailable rather
  // than "no database configured" -- fail loudly instead of silently
  // skipping this suite's coverage of the sequential dbmate migrations.
  describe('pg sequential dbmate migrations', () => {
    it('fails because REQUIRE_INTEGRATION_DB is set but DATABASE_URL is not', () => {
      throw new Error(
        'REQUIRE_INTEGRATION_DB=1 but DATABASE_URL is not set: the integration database is unavailable, ' +
          'so the sequential dbmate migrations suite cannot run.',
      );
    });
  });
} else if (!databaseUrl) {
  describe.skip('pg sequential dbmate migrations (set DATABASE_URL to run)', () => {
    it.skip('skipped', () => {});
  });
} else {
  // Dedicated schema, distinct from `duraflows_pg_it` (used by
  // pg-adapter.integration.test.ts), so this suite's DDL/DML can never
  // disturb the other suite's schema or its `generateMigrationSql()`
  // bootstrap even when both run against the same database concurrently.
  const pool = new Pool({
    connectionString: databaseUrl,
    options: '-c search_path=duraflows_pg_it_migrations',
  });
  const transactionRunner = new PgTransactionRunner(pool);
  const instanceStore = new PgWorkflowInstanceStore(pool);
  const historyStore = new PgWorkflowHistoryStore(pool);
  const definitionStore = new PgWorkflowDefinitionStore(pool);
  const idempotencyStore = new PgWorkflowIdempotencyStore(pool);

  beforeAll(async () => {
    const client = await pool.connect();
    try {
      await client.query('CREATE SCHEMA IF NOT EXISTS duraflows_pg_it_migrations');
      await client.query(
        'DROP TABLE IF EXISTS workflow_history, workflow_instances, workflow_definitions CASCADE',
      );
      for (const filename of MIGRATION_FILENAMES) {
        await client.query(extractUpSql(filename));
      }
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    const client = await pool.connect();
    try {
      await client.query('DROP SCHEMA IF EXISTS duraflows_pg_it_migrations CASCADE');
    } finally {
      client.release();
    }
    await pool.end();
  });

  runDatabaseDurableCases(
    'incremental 008',
    () => pgWorkflowProviders(pool, { durableExecution: true }),
    async (uuid) => {
      const { rows } = await pool.query<{ lease_until: Date | null }>(
        'SELECT lease_until FROM workflow_executions WHERE uuid = $1',
        [uuid],
      );
      expect(rows).toHaveLength(1);
      return rows[0].lease_until;
    },
    async () => {
      await pool.query(
        'TRUNCATE workflow_history, workflow_instances, workflow_definitions CASCADE',
      );
    },
  );

  it("007's incremental schema stores receipts and cascades instance deletion", async () => {
    const uuid = randomUUID();
    await pool.query(
      "INSERT INTO workflow_instances (uuid, workflow_name, current_state) VALUES ($1, 'idempotency-migration', 'new')",
      [uuid],
    );
    await transactionRunner.runInTransaction(async () => {
      await instanceStore.lockByUuid(uuid);
      await idempotencyStore.reserve({
        workflowInstanceUuid: uuid,
        key: 'migration-key',
        eventName: 'Submit',
      });
      await idempotencyStore.complete(uuid, 'migration-key', {
        outcome: 'success',
        fromState: 'new',
        toState: 'done',
        commandResults: [],
        historyUuid: randomUUID(),
      });
      expect((await idempotencyStore.find(uuid, 'migration-key'))!.result!.outcome).toBe('success');
    });
    await pool.query('DELETE FROM workflow_instances WHERE uuid = $1', [uuid]);
    expect(
      (
        await pool.query(
          'SELECT * FROM workflow_event_idempotency WHERE workflow_instance_uuid = $1',
          [uuid],
        )
      ).rows,
    ).toEqual([]);
  });

  describe('pg sequential dbmate migrations (001 -> 006 applied in order)', () => {
    it('produces a schema the instance store can write to, including definitionVersion', async () => {
      const instance = {
        uuid: randomUUID(),
        workflowName: 'sequential-migration-test',
        currentState: 'initial',
        version: 0,
        definitionVersion: 7,
        expiresAt: null,
        timeoutRetry: null,
        lastTransitionAt: new Date('2026-01-01T00:00:00Z'),
        context: {},
        metadata: {},
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
      };

      await transactionRunner.runInTransaction(() => instanceStore.create(instance));
      const fetched = await instanceStore.findByUuid(instance.uuid);
      expect(fetched).not.toBeNull();
      expect(fetched!.definitionVersion).toBe(7);
    });

    it('produces a schema the history store can write to, including definitionVersion', async () => {
      const instance = {
        uuid: randomUUID(),
        workflowName: 'sequential-migration-test',
        currentState: 'initial',
        version: 0,
        definitionVersion: null,
        expiresAt: null,
        timeoutRetry: null,
        lastTransitionAt: new Date('2026-01-01T00:00:00Z'),
        context: {},
        metadata: {},
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
      };
      await transactionRunner.runInTransaction(() => instanceStore.create(instance));

      await historyStore.append({
        workflowInstanceUuid: instance.uuid,
        fromState: 'initial',
        eventName: 'Go',
        toState: 'next',
        outcome: 'success',
        commandResultsJson: [],
        definitionVersion: 2,
      });

      const [record] = await historyStore.findByInstanceUuid(instance.uuid);
      expect(record.definitionVersion).toBe(2);
    });

    it('produces a schema the definition store can write to and read back', async () => {
      const definitionJson: WorkflowDefinition = {
        name: 'sequential-migration-test',
        version: 1,
        initialState: 'start',
        states: {
          start: { events: { Go: { targetState: 'done' } } },
          done: {},
        },
      };

      const ensured = await definitionStore.ensure({
        workflowName: 'sequential-migration-test',
        version: 1,
        contentHash: `sha256:${'cd'.repeat(32)}`,
        definitionJson,
      });
      expect(ensured.workflowName).toBe('sequential-migration-test');
      expect(ensured.version).toBe(1);

      const found = await definitionStore.findByNameAndVersion('sequential-migration-test', 1);
      expect(found).not.toBeNull();
      expect(found!.contentHash).toBe(`sha256:${'cd'.repeat(32)}`);
      expect(found!.definitionJson).toEqual(definitionJson);
    });

    it("gives existing and new rows the 'never failed' timeout retry defaults", async () => {
      const uuid = randomUUID();
      await pool.query(
        `INSERT INTO workflow_instances (uuid, workflow_name, current_state) VALUES ($1, 'sequential-migration-test', 'initial')`,
        [uuid],
      );
      const { rows } = await pool.query(
        'SELECT timeout_attempts, timeout_retry_at, timeout_last_error, timeout_parked_at FROM workflow_instances WHERE uuid = $1',
        [uuid],
      );
      expect(rows[0]).toEqual({
        timeout_attempts: 0,
        timeout_retry_at: null,
        timeout_last_error: null,
        timeout_parked_at: null,
      });
    });

    it('002 ignores a legacy workflow_history table in a schema that is not on the search path', async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('CREATE SCHEMA duraflows_pg_it_legacy');
        await client.query(
          'CREATE TABLE duraflows_pg_it_legacy.workflow_history (triggered_by_type text, triggered_by_uuid uuid)',
        );
        await client.query(extractUpSql('002_replace_trigger_with_metadata.sql'));
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it('002 still converts a legacy workflow_history table on the search path', async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('CREATE SCHEMA duraflows_pg_it_legacy');
        await client.query('SET LOCAL search_path = duraflows_pg_it_legacy');
        await client.query(
          'CREATE TABLE workflow_history (triggered_by_type text, triggered_by_uuid uuid)',
        );
        await client.query("INSERT INTO workflow_history (triggered_by_type) VALUES ('user')");
        await client.query(extractUpSql('002_replace_trigger_with_metadata.sql'));
        const { rows } = await client.query('SELECT * FROM workflow_history');
        expect(rows).toEqual([{ trigger_metadata_json: { type: 'user', actorUuid: null } }]);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it("005's up migration skips columns and indexes that already exist", async () => {
      // Models an operator who added the columns and pre-built both indexes
      // CONCURRENTLY before running the migration: re-applying it must be a no-op.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(extractUpSql('005_timeout_retries.sql'));
        const indexes = await client.query(
          `SELECT indexname FROM pg_indexes
           WHERE schemaname = 'duraflows_pg_it_migrations' AND indexname LIKE 'workflow_instances_timeout_%'
           ORDER BY indexname`,
        );
        expect(indexes.rows.map((r: { indexname: string }) => r.indexname)).toEqual([
          'workflow_instances_timeout_due_idx',
          'workflow_instances_timeout_parked_idx',
        ]);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it("005's down migration removes the timeout retry columns and indexes", async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(extractDownSql('005_timeout_retries.sql'));
        const columns = await client.query(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema = 'duraflows_pg_it_migrations' AND table_name = 'workflow_instances'
             AND column_name LIKE 'timeout_%'`,
        );
        const indexes = await client.query(
          `SELECT indexname FROM pg_indexes
           WHERE schemaname = 'duraflows_pg_it_migrations' AND indexname LIKE 'workflow_instances_timeout_%'`,
        );
        expect(columns.rows).toEqual([]);
        expect(indexes.rows).toEqual([]);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it('006 creates the definition-version index and its down migration drops it', async () => {
      const client = await pool.connect();
      const indexQuery = `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'duraflows_pg_it_migrations'
          AND indexname = 'workflow_instances_definition_version_idx'`;
      try {
        await client.query('BEGIN');
        expect((await client.query(indexQuery)).rows).toHaveLength(1);
        await client.query(extractUpSql('006_definition_version_index.sql'));
        expect((await client.query(indexQuery)).rows).toHaveLength(1);
        await client.query(extractDownSql('006_definition_version_index.sql'));
        expect((await client.query(indexQuery)).rows).toEqual([]);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });
  });
}
