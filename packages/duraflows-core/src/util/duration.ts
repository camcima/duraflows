import type { WorkflowTimeoutDefinition } from "../types/definition.js";

/**
 * Upper bound, in milliseconds, on a timeout's total duration and on the
 * `timeoutRetry` delays: 1e15 ms, about 31,700 years. A deadline is
 * `now + duration`, and a JavaScript `Date` holds at most 8.64e15 ms from the
 * epoch, so every realistic `now` plus this bound is still a valid `Date`.
 */
export const MAX_TIMEOUT_MS = 1e15;

/** Human-readable form of `MAX_TIMEOUT_MS`, for error messages. */
export const MAX_TIMEOUT_DESCRIPTION = `${MAX_TIMEOUT_MS} ms (about 31,700 years)`;

/** A timeout's total duration in milliseconds; absent or zero fields contribute nothing. */
export function timeoutDurationMs(timeout: WorkflowTimeoutDefinition): number {
  let total = 0;
  if (timeout.afterMinutes) total += timeout.afterMinutes * 60_000;
  if (timeout.afterHours) total += timeout.afterHours * 3_600_000;
  if (timeout.afterDays) total += timeout.afterDays * 86_400_000;
  return total;
}
