import type { CommandResult, WorkflowCommand, WorkflowExecutionContext } from '../types/runtime.js';
import type { WorkflowCommandRef } from '../types/definition.js';
import type { WorkflowTransactionRunner } from '../types/persistence.js';
import type { WorkflowCommandRegistry } from '../registry/command-registry.js';
import { deepFreeze } from '../util/deep-freeze.js';
import { describeThrown, WorkflowError } from '../errors/index.js';
import { sanitizeDiagnostic } from '../runtime/sanitize-diagnostic.js';
import {
  assertCommandResult,
  contextLeftBy,
  replaceContents,
  unstorableOutput,
} from './command-output.js';

/** A sanitized string property of a thrown value, or undefined when it is absent, not a string, or its getter throws. */
function readDiagnostic(read: () => unknown): string | undefined {
  try {
    const value = read();
    return typeof value === 'string' ? sanitizeDiagnostic(value) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The persisted `{ name, message, stack? }` shape of a best-effort throw. Every
 * string is bounded and safe for PostgreSQL text/JSONB, and no getter on a
 * hostile thrown value can escape, so the conversion never aborts the transition.
 */
function toSerializableError(
  value: unknown,
  message: string,
): { name: string; message: string; stack?: string } {
  let isError = false;
  try {
    isError = value instanceof Error;
  } catch {
    // A revoked Proxy throws on prototype lookup; treat it as a non-Error value.
  }
  if (!isError) return { name: 'UnknownError', message };
  const error = value as Error;
  const stack = readDiagnostic(() => error.stack);
  return {
    name: readDiagnostic(() => error.name) ?? 'Error',
    message,
    ...(stack === undefined ? {} : { stack }),
  };
}

export interface CommandExecutionResult {
  outcome: 'success' | 'failure';
  commandResults: CommandResult[];
}

export class CommandExecutor {
  /**
   * With a `transactionRunner`, each best-effort command runs in a nested
   * transaction (a savepoint), so its failure undoes its own writes and leaves
   * the enclosing transaction usable: PostgreSQL otherwise aborts the whole
   * transaction on the first failed statement, caught or not.
   */
  constructor(
    private readonly commandRegistry: WorkflowCommandRegistry,
    private readonly transactionRunner?: Pick<WorkflowTransactionRunner, 'runInTransaction'>,
  ) {}

  async execute(
    commands: WorkflowCommandRef[],
    subject: unknown,
    context: WorkflowExecutionContext,
  ): Promise<CommandExecutionResult> {
    if (commands.length === 0) {
      return { outcome: 'success', commandResults: [] };
    }

    const commandResults: CommandResult[] = [];

    for (const [index, commandRef] of commands.entries()) {
      const command: WorkflowCommand = this.commandRegistry.get(commandRef.name);
      const commandContext: WorkflowExecutionContext = {
        ...context,
        commandMetadata: deepFreeze(structuredClone(commandRef.metadata ?? {})),
        ...(context.timeout && {
          timeout: {
            ...context.timeout,
            idempotencyKey: `${context.timeout.idempotencyKey}:${index}`,
          },
        }),
      };
      let result: CommandResult;

      try {
        result =
          command.bestEffort && this.transactionRunner
            ? await this.transactionRunner.runInTransaction(async () =>
                command.execute(subject, commandContext),
              )
            : await command.execute(subject, commandContext);
        assertCommandResult(commandRef.name, result);
      } catch (error: unknown) {
        if (command.bestEffort) {
          const message = sanitizeDiagnostic(describeThrown(error));
          result = {
            ok: false,
            code: 'BEST_EFFORT_THROWN',
            message,
            error: toSerializableError(error, message),
          };
        } else {
          throw error;
        }
      }

      const left = contextLeftBy(commandRef.name, commandContext);
      const problem = unstorableOutput(`"${commandRef.name}"`, 'context', left);
      if (problem !== undefined) throw new WorkflowError(problem);
      // In place: the caller and later onEnter hops hold this same object.
      if (left !== context.context) replaceContents(context.context, left);

      commandResults.push(result);

      if (!result.ok && !command.bestEffort) {
        return { outcome: 'failure', commandResults };
      }
    }

    return { outcome: 'success', commandResults };
  }
}
