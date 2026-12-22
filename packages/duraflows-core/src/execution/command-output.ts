import type { CommandResult, WorkflowExecutionContext } from '../types/runtime.js';
import { describeThrown, WorkflowError } from '../errors/index.js';
import { sanitizeDiagnostic } from '../runtime/sanitize-diagnostic.js';
import { assertStorableJson } from '../util/storable-input.js';

/**
 * Why PostgreSQL could not store what a command returned or left in its
 * context, or `undefined` when it can. Checked right after the command, so the
 * diagnostic names it instead of surfacing later as a raw driver error.
 */
export function unstorableOutput(
  command: string,
  field: 'result' | 'context',
  value: unknown,
): string | undefined {
  try {
    assertStorableJson(value, field);
    return undefined;
  } catch (error) {
    return sanitizeDiagnostic(
      `Command ${command} ${field === 'result' ? 'returned' : 'left'} a ${field} PostgreSQL cannot store: ${describeThrown(error)}`,
    );
  }
}

export function assertCommandResult(name: string, result: CommandResult): void {
  if (typeof result !== 'object' || result === null)
    throw new WorkflowError(`Command "${name}" must return a CommandResult`);
  const problem = unstorableOutput(`"${name}"`, 'result', result);
  if (problem !== undefined) throw new WorkflowError(problem);
}

/** Makes `target` hold exactly `source`'s own entries, including one named `__proto__`. */
export function replaceContents(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): void {
  const entries = Object.entries(source);
  for (const key of Object.keys(target)) delete target[key];
  for (const [key, value] of entries)
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
}

/**
 * The context a command leaves behind. A command gets its own execution
 * context object, so `ctx.context = {...}` changes only that copy; the caller
 * must carry the new object over or the assignment is lost.
 */
export function contextLeftBy(
  name: string,
  commandContext: WorkflowExecutionContext,
): Record<string, unknown> {
  const context: unknown = commandContext.context;
  if (typeof context !== 'object' || context === null || Array.isArray(context))
    throw new WorkflowError(`Command "${name}" set ctx.context to a value that is not an object`);
  return context as Record<string, unknown>;
}
