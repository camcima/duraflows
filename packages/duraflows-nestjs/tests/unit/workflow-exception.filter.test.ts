import { describe, it, expect, vi } from 'vitest';
import { Logger, type ArgumentsHost } from '@nestjs/common';
import {
  ConcurrentModificationError,
  WorkflowError,
  WorkflowInstanceNotFoundError,
  InvalidEventError,
  InvalidArgumentError,
  IncompatibleDefinitionError,
  MigrationInterruptedError,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  WorkflowNotFoundError,
  DurableExecutionNotFoundError,
  DurableExecutionStateError,
  DurableExecutionNotSupportedError,
  IdempotencyNotSupportedError,
} from '@duraflows/core';
import { WorkflowExceptionFilter } from '../../src/filters/workflow-exception.filter.js';
// Imported statically: a dynamic import of the whole entry point can exceed the 5s test timeout
// under coverage instrumentation.
import * as nest from '../../src/index.js';

// The filter must stay platform-agnostic: it may only call `.status(...).send(...)`,
// which exists on both Express and Fastify replies (`.json()` is Express-only).
function mockHost() {
  const send = vi.fn();
  const status = vi.fn().mockReturnValue({ send });
  const host = {
    switchToHttp: () => ({ getResponse: () => ({ status }) }),
  } as unknown as ArgumentsHost;
  return { host, status, send };
}

describe('WorkflowExceptionFilter', () => {
  it.each([IdempotencyConflictError, IdempotencyInProgressError])(
    'maps %s to 409',
    (ErrorClass) => {
      const { host, status } = mockHost();
      new WorkflowExceptionFilter().catch(new ErrorClass('instance'), host);
      expect(status).toHaveBeenCalledWith(409);
    },
  );
  it('maps WorkflowInstanceNotFoundError to 404', () => {
    const { host, status, send } = mockHost();
    new WorkflowExceptionFilter().catch(new WorkflowInstanceNotFoundError('abc'), host);
    expect(status).toHaveBeenCalledWith(404);
    expect(send).toHaveBeenCalledWith({
      statusCode: 404,
      error: 'Not Found',
      message: 'Workflow instance "abc" not found',
    });
  });

  it('maps WorkflowNotFoundError to 404 instead of a generic 500', () => {
    const { host, status, send } = mockHost();
    new WorkflowExceptionFilter().catch(new WorkflowNotFoundError('orders'), host);
    expect(status).toHaveBeenCalledWith(404);
    expect(send).toHaveBeenCalledWith({
      statusCode: 404,
      error: 'Not Found',
      message: 'Workflow "orders": Workflow not found in registry',
    });
  });

  it('maps DurableExecutionNotFoundError to 404, matching GET on a missing execution', () => {
    const { host, status, send } = mockHost();
    new WorkflowExceptionFilter().catch(new DurableExecutionNotFoundError('abc'), host);
    expect(status).toHaveBeenCalledWith(404);
    expect(send).toHaveBeenCalledWith({
      statusCode: 404,
      error: 'Not Found',
      message: 'Durable execution not found',
    });
  });

  it('maps DurableExecutionStateError to 409 Conflict', () => {
    const { host, status, send } = mockHost();
    const error = new DurableExecutionStateError(
      'abc',
      'pending',
      'Only parked executions can be retried',
    );
    new WorkflowExceptionFilter().catch(error, host);
    expect(status).toHaveBeenCalledWith(409);
    expect(send).toHaveBeenCalledWith({
      statusCode: 409,
      error: 'Conflict',
      message: error.message,
    });
  });

  // A missing optional capability is a deployment choice, not a server fault:
  // answer 501 with a fixed message rather than an opaque, logged 500.
  it.each([
    [
      'DurableExecutionNotSupportedError',
      () => new DurableExecutionNotSupportedError(),
      'Durable execution',
    ],
    ['IdempotencyNotSupportedError', () => new IdempotencyNotSupportedError(), 'Event idempotency'],
  ] as const)('maps %s to 501 Not Implemented without logging', (_name, makeError, feature) => {
    const { host, status, send } = mockHost();
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    try {
      new WorkflowExceptionFilter().catch(makeError(), host);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
    expect(status).toHaveBeenCalledWith(501);
    expect(send).toHaveBeenCalledWith({
      statusCode: 501,
      error: 'Not Implemented',
      message: `${feature} is not enabled on this server`,
    });
  });

  it('maps InvalidEventError to 409', () => {
    const { host, status, send } = mockHost();
    new WorkflowExceptionFilter().catch(new InvalidEventError('abc', 'draft', 'approve'), host);
    expect(status).toHaveBeenCalledWith(409);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 409, error: 'Conflict' }),
    );
  });

  it('maps IncompatibleDefinitionError to 409 with its message', () => {
    const { host, status, send } = mockHost();
    const error = new IncompatibleDefinitionError('abc', 'order', 'review', 2);
    new WorkflowExceptionFilter().catch(error, host);
    expect(status).toHaveBeenCalledWith(409);
    expect(send).toHaveBeenCalledWith({
      statusCode: 409,
      error: 'Conflict',
      message: error.message,
    });
  });

  it('maps InvalidArgumentError to 400 Bad Request', () => {
    const { host, status, send } = mockHost();
    new WorkflowExceptionFilter().catch(
      new InvalidArgumentError('limit must be a positive integer, got 0'),
      host,
    );
    expect(status).toHaveBeenCalledWith(400);
    expect(send).toHaveBeenCalledWith({
      statusCode: 400,
      error: 'Bad Request',
      message: 'limit must be a positive integer, got 0',
    });
  });

  it('maps any other WorkflowError to a generic 500 without leaking the message', () => {
    const { host, status, send } = mockHost();
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    try {
      new WorkflowExceptionFilter().catch(new WorkflowError('internal detail: uuid xyz'), host);
    } finally {
      errorSpy.mockRestore();
    }
    expect(status).toHaveBeenCalledWith(500);
    expect(send).toHaveBeenCalledWith({
      statusCode: 500,
      error: 'Internal Server Error',
      message: 'Internal server error',
    });
  });

  it('maps ConcurrentModificationError to 409', () => {
    const { host, status, send } = mockHost();
    const error = new ConcurrentModificationError('abc', 3);
    new WorkflowExceptionFilter().catch(error, host);
    expect(status).toHaveBeenCalledWith(409);
    expect(send).toHaveBeenCalledWith({
      statusCode: 409,
      error: 'Conflict',
      message: error.message,
    });
  });

  it('logs the underlying error on the generic 500 path', () => {
    const { host } = mockHost();
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    try {
      new WorkflowExceptionFilter().catch(
        new WorkflowError('optimistic locking failure: xyz'),
        host,
      );
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0][0]).toBe('optimistic locking failure: xyz');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('prefers the wrapped cause when logging the generic 500', () => {
    const { host } = mockHost();
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    try {
      const cause = new Error('ECONNREFUSED 127.0.0.1:5432');
      new WorkflowExceptionFilter().catch(
        new WorkflowError('command resolution failed', cause),
        host,
      );
      expect(errorSpy).toHaveBeenCalledTimes(1);
      // The wrapper message stays for context, but the cause's message and
      // stack are surfaced so the underlying failure is diagnosable.
      expect(errorSpy.mock.calls[0][0]).toBe(
        'command resolution failed (cause: ECONNREFUSED 127.0.0.1:5432)',
      );
      expect(errorSpy.mock.calls[0][1]).toBe(cause.stack);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('escapes control characters in the logged message and stack head so text cannot forge log lines', () => {
    const { host } = mockHost();
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    try {
      const error = new WorkflowError('bad\r\n[Nest] 1  - LOG forged\u2028end');
      new WorkflowExceptionFilter().catch(error, host);
      const [message, stack] = errorSpy.mock.calls[0] as [string, string];
      expect(message).toBe('bad\\u000d\\u000a[Nest] 1  - LOG forged\\u2028end');
      expect(
        stack.startsWith('WorkflowError: bad\\u000d\\u000a[Nest] 1  - LOG forged\\u2028end\n'),
      ).toBe(true);
      expect(stack.split('\n').slice(1).join('\n')).toBe(
        error.stack!.split('\n').slice(2).join('\n'),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('caps the logged message at 2000 characters', () => {
    const { host } = mockHost();
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    try {
      new WorkflowExceptionFilter().catch(new WorkflowError('x'.repeat(5000)), host);
      expect(errorSpy.mock.calls[0][0]).toBe(`${'x'.repeat(2000)}…`);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('logs a stack whose head does not match the message unchanged', () => {
    const { host } = mockHost();
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    try {
      const error = new WorkflowError('message');
      error.stack = 'custom stack';
      new WorkflowExceptionFilter().catch(error, host);
      expect(errorSpy.mock.calls[0][1]).toBe('custom stack');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('does not log on the mapped 404/409 paths', () => {
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    try {
      const { host } = mockHost();
      new WorkflowExceptionFilter().catch(new WorkflowInstanceNotFoundError('abc'), host);
      new WorkflowExceptionFilter().catch(new InvalidEventError('abc', 'draft', 'approve'), host);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('re-exports IncompatibleDefinitionError from the package entry point', () => {
    expect(nest.IncompatibleDefinitionError).toBe(IncompatibleDefinitionError);
  });

  it('re-exports MigrationInterruptedError from the package entry point', () => {
    expect(nest.MigrationInterruptedError).toBe(MigrationInterruptedError);
  });

  it('re-exports the not-found and execution-state errors from the package entry point', () => {
    expect(nest.WorkflowNotFoundError).toBe(WorkflowNotFoundError);
    expect(nest.DurableExecutionNotFoundError).toBe(DurableExecutionNotFoundError);
    expect(nest.DurableExecutionStateError).toBe(DurableExecutionStateError);
  });
});
