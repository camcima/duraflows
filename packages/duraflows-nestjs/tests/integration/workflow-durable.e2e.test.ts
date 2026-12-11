import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Inject, Injectable, Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkflowModule, WORKFLOW_EXECUTION_STORE } from '../../src/index.js';
import type { WorkflowExecutionStore } from '@duraflows/core';
import { createInMemoryPersistence } from '../../../duraflows-core/tests/helpers/in-memory-persistence.js';
@Injectable()
class Consumer {
  constructor(@Inject(WORKFLOW_EXECUTION_STORE) readonly store: WorkflowExecutionStore) {}
}
describe.each(['sync', 'async'])('NestJS %s durable execution', (mode) => {
  let app: INestApplication,
    baseUrl: string,
    fail = false,
    gate: { entered: () => void; release: Promise<void> } | undefined;
  const persistence = createInMemoryPersistence({ durableExecution: true });
  class Command {
    async execute() {
      if (fail) throw new Error('offline');
      if (gate) {
        gate.entered();
        await gate.release;
      }
      return { ok: true };
    }
  }
  async function request(path: string, body?: unknown) {
    const response = await fetch(
      `${baseUrl}${path}`,
      body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          },
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }
  async function enqueue() {
    const created = await request('/workflows', { workflowName: 'durable-http' });
    const accepted = await request(`/workflows/${String(created.body.uuid)}/executions/go`, {
      idempotencyKey: 'key',
    });
    expect(accepted.status).toBe(201);
    return {
      instance: created.body.uuid as string,
      uuid: accepted.body.uuid as string,
      body: accepted.body,
    };
  }
  function expectLeaseTokenOmitted(body: Record<string, unknown>) {
    expect(body).not.toHaveProperty('leaseToken');
    expect(body).toHaveProperty('leaseUntil');
  }
  beforeAll(async () => {
    const config = {
      persistence,
      durableExecution: { maxAttempts: 1 },
      workflows: [
        {
          name: 'durable-http',
          initialState: 'new',
          states: {
            new: { events: { go: { targetState: 'done', commands: [{ name: 'work' }] } } },
            done: {},
          },
        },
      ],
    };
    const commands = [{ name: 'work', useClass: Command }];
    const module =
      mode === 'sync'
        ? WorkflowModule.forRoot({ ...config, commands, enableControllers: true })
        : WorkflowModule.forRootAsync({
            commands,
            enableControllers: true,
            useFactory: async () => config,
          });
    @Module({ imports: [module], providers: [Consumer] })
    class App {}
    app = await NestFactory.create(App, { logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });
  afterAll(async () => {
    await app?.close();
  });
  it('exports the optional store and processes accepted work over HTTP', async () => {
    expect(app.get(Consumer).store).toBe(persistence.executionStore);
    const e = await enqueue();
    expect((await request(`/workflows/${e.instance}/events/go`, {})).status).toBe(409);
    expect((await request('/workflows/executions/process', {})).body.completed).toEqual([e.uuid]);
    expect((await request(`/workflows/executions/${e.uuid}`)).body.status).toBe('completed');
  });
  it('supports operator retry and cancellation and validates input', async () => {
    fail = true;
    const e = await enqueue();
    expect((await request('/workflows/executions/process', {})).body.parked).toEqual([e.uuid]);
    fail = false;
    const retried = await request(`/workflows/executions/${e.uuid}/retry`, {});
    expect(retried.body.status).toBe('pending');
    expectLeaseTokenOmitted(retried.body);
    expect((await request(`/workflows/executions/${e.uuid}/retry`, {})).status).toBe(409);
    const cancelled = await request(`/workflows/executions/${e.uuid}/cancel`, {});
    expect(cancelled.body.status).toBe('cancelled');
    expectLeaseTokenOmitted(cancelled.body);
    expect((await request(`/workflows/executions/${e.uuid}/cancel`, {})).status).toBe(409);
    const missing = '00000000-0000-4000-8000-000000000000';
    expect((await request(`/workflows/executions/${missing}/retry`, {})).status).toBe(404);
    expect((await request(`/workflows/executions/${missing}/cancel`, {})).status).toBe(404);
    expect((await request(`/workflows/${e.instance}/executions/go`, {})).status).toBe(400);
    expect(
      (await request('/workflows/executions/00000000-0000-4000-8000-000000000000')).status,
    ).toBe(404);
  });
  it('omits leaseToken but keeps leaseUntil on execution responses, including a leased execution', async () => {
    let entered!: () => void, release!: () => void;
    const reached = new Promise<void>((resolve) => (entered = resolve));
    gate = { entered, release: new Promise<void>((resolve) => (release = resolve)) };
    try {
      const e = await enqueue();
      expectLeaseTokenOmitted(e.body);
      const processing = request('/workflows/executions/process', {});
      await reached;
      const stored = await persistence.executionStore!.findByUuid(e.uuid);
      expect(stored?.status).toBe('running');
      expect(stored?.leaseToken).toEqual(expect.any(String));
      const leased = await request(`/workflows/executions/${e.uuid}`);
      expect(leased.status).toBe(200);
      expect(leased.body.status).toBe('running');
      expectLeaseTokenOmitted(leased.body);
      expect(leased.body.leaseUntil).toBe(stored?.leaseUntil);
      expect(leased.body.definition).toEqual(stored?.definition);
      gate = undefined;
      release();
      expect((await processing).body.completed).toEqual([e.uuid]);
      expect(
        JSON.stringify((await request('/workflows/executions/process', {})).body),
      ).not.toContain('leaseToken');
    } finally {
      gate = undefined;
      release();
    }
  });
});
