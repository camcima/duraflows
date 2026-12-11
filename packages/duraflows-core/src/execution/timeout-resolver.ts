import type { WorkflowDefinition, WorkflowTimeoutDefinition } from '../types/definition.js';
import { WorkflowError } from '../errors/index.js';
import { timeoutDurationMs } from '../util/duration.js';

export class TimeoutResolver {
  computeDeadline(definition: WorkflowDefinition, stateName: string, now: Date): Date | null {
    const timeout = this.findTimeout(definition, stateName);
    if (!timeout) return null;

    const totalMs = timeoutDurationMs(timeout);
    if (totalMs <= 0) return null;

    const deadline = new Date(now.getTime() + totalMs);
    // Validation bounds the duration (MAX_TIMEOUT_MS), but never persist an
    // Invalid Date: PostgreSQL would reject the write with an opaque error.
    if (Number.isNaN(deadline.getTime())) {
      throw new WorkflowError(
        `Timeout deadline of state "${stateName}" is out of range: now (${now.toISOString()}) + ${totalMs} ms ` +
          'is not a valid Date',
      );
    }
    return deadline;
  }

  getTimeoutEventName(definition: WorkflowDefinition, stateName: string): string | null {
    const stateDef = definition.states[stateName];
    if (!stateDef?.events) return null;

    for (const [eventName, eventDef] of Object.entries(stateDef.events)) {
      if (eventDef.timeout) return eventName;
    }
    return null;
  }

  private findTimeout(
    definition: WorkflowDefinition,
    stateName: string,
  ): WorkflowTimeoutDefinition | null {
    const stateDef = definition.states[stateName];
    if (!stateDef?.events) return null;

    for (const eventDef of Object.values(stateDef.events)) {
      if (eventDef.timeout) return eventDef.timeout;
    }
    return null;
  }
}
