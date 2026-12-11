import 'reflect-metadata';
import { describe, it, expect, vi } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import type { DurableWorkflowExecution } from '@duraflows/core';
import { WorkflowExecutionController } from '../../src/controllers/workflow-execution.controller.js';
import type {
  TriggerEventDto,
  TriggerEventParamsDto,
  TimeoutProcessQueryDto,
} from '../../src/controllers/dto/index.js';
import type { WorkflowService } from '../../src/services/workflow.service.js';

const UUID = '00000000-0000-4000-8000-000000000001';
const LEASE_UNTIL = '2026-12-04T12:00:30.000Z';

function leasedExecution(
  overrides: Partial<DurableWorkflowExecution> = {},
): DurableWorkflowExecution {
  return {
    uuid: UUID,
    workflowInstanceUuid: '00000000-0000-4000-8000-000000000002',
    workflowName: 'durable-http',
    eventName: 'go',
    idempotencyKey: 'key',
    status: 'running',
    revision: 3,
    definition: { name: 'durable-http', initialState: 'new', states: { new: {} } },
    bestEffortCommands: [],
    instanceVersion: 1,
    fromState: 'new',
    initialContext: { a: 1 },
    metadata: {},
    triggerMetadata: {},
    journal: [],
    result: null,
    attempts: 1,
    lastError: null,
    availableAt: '2026-12-04T12:00:00.000Z',
    leaseToken: 'secret-fencing-token',
    leaseUntil: LEASE_UNTIL,
    createdAt: '2026-12-04T12:00:00.000Z',
    updatedAt: '2026-12-04T12:00:00.000Z',
    policy: { maxAttempts: 3, initialDelayMs: 1000, maxDelayMs: 60000, leaseDurationMs: 30000 },
    maxOnEnterDepth: 10,
    ...overrides,
  };
}

function createMocks(execution: DurableWorkflowExecution | null = leasedExecution()) {
  const service = {
    enqueueEvent: vi.fn().mockResolvedValue(execution),
    getExecution: vi.fn().mockResolvedValue(execution),
    retryExecution: vi.fn().mockResolvedValue(execution),
    cancelExecution: vi.fn().mockResolvedValue(execution),
    processPendingExecutions: vi.fn().mockResolvedValue({
      processed: 1,
      completed: [UUID],
      progressed: [],
      retrying: [],
      parked: [],
      skipped: [],
      failed: [],
    }),
  };
  const controller = new WorkflowExecutionController(service as unknown as WorkflowService);
  return { controller, service };
}

function expectLeaseTokenOmitted(response: object, source: DurableWorkflowExecution) {
  expect(response).not.toHaveProperty('leaseToken');
  expect(response).toHaveProperty('leaseUntil', LEASE_UNTIL);
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured only to drop it
  const { leaseToken, ...rest } = source;
  expect(response).toEqual(rest);
  // The record returned by the runtime may be a shared reference; it must not be mutated.
  expect(source.leaseToken).toBe('secret-fencing-token');
  expect(response).not.toBe(source);
}

describe('WorkflowExecutionController', () => {
  it('enqueue() omits leaseToken and keeps leaseUntil', async () => {
    const { controller, service } = createMocks();
    const response = await controller.enqueue(
      { workflowInstanceUuid: UUID, eventName: 'go' } as TriggerEventParamsDto,
      { idempotencyKey: 'key' } as TriggerEventDto,
    );
    expect(service.enqueueEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowInstanceUuid: UUID,
        eventName: 'go',
        idempotencyKey: 'key',
      }),
    );
    expectLeaseTokenOmitted(response, await service.enqueueEvent.mock.results[0].value);
  });

  it('enqueue() rejects a missing idempotencyKey', async () => {
    const { controller, service } = createMocks();
    await expect(
      controller.enqueue(
        { workflowInstanceUuid: UUID, eventName: 'go' } as TriggerEventParamsDto,
        {} as TriggerEventDto,
      ),
    ).rejects.toThrow('enqueueEvent requires idempotencyKey');
    expect(service.enqueueEvent).not.toHaveBeenCalled();
  });

  it('get() omits leaseToken and keeps leaseUntil for a leased execution', async () => {
    const { controller, service } = createMocks();
    const response = await controller.get(UUID);
    expect(service.getExecution).toHaveBeenCalledWith(UUID);
    expectLeaseTokenOmitted(response, await service.getExecution.mock.results[0].value);
  });

  it('get() throws NotFoundException when the execution is missing', async () => {
    const { controller } = createMocks(null);
    await expect(controller.get(UUID)).rejects.toThrow(NotFoundException);
  });

  it('retry() omits leaseToken and keeps leaseUntil', async () => {
    const { controller, service } = createMocks();
    const response = await controller.retry(UUID);
    expect(service.retryExecution).toHaveBeenCalledWith(UUID);
    expectLeaseTokenOmitted(response, await service.retryExecution.mock.results[0].value);
  });

  it('cancel() omits leaseToken and keeps leaseUntil', async () => {
    const { controller, service } = createMocks();
    const response = await controller.cancel(UUID);
    expect(service.cancelExecution).toHaveBeenCalledWith(UUID);
    expectLeaseTokenOmitted(response, await service.cancelExecution.mock.results[0].value);
  });

  it('process() returns the UUID-list summary unchanged', async () => {
    const { controller, service } = createMocks();
    const response = await controller.process({ limit: 5 } as TimeoutProcessQueryDto);
    expect(service.processPendingExecutions).toHaveBeenCalledWith({ limit: 5 });
    expect(response).toBe(await service.processPendingExecutions.mock.results[0].value);
  });
});
