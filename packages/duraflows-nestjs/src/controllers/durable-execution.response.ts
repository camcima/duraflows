import type { DurableWorkflowExecution } from '@duraflows/core';

/**
 * A durable execution as returned by the NestJS REST controllers: the store
 * record without `leaseToken`, the internal fencing token no public API accepts.
 * `leaseUntil` is kept so operators can tell when cancel stops returning 409.
 */
export type DurableExecutionResponse = Omit<DurableWorkflowExecution, 'leaseToken'>;

/** Builds a new response object; the record (possibly a shared reference) is not mutated. */
export function toDurableExecutionResponse(
  execution: DurableWorkflowExecution,
): DurableExecutionResponse {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured only to drop it
  const { leaseToken, ...response } = execution;
  return response;
}
