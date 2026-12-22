import { randomUUID } from 'node:crypto';
import type { WorkflowDefinition } from '../types/definition.js';
import type { CommandResult, WorkflowExecutionContext } from '../types/runtime.js';
import type { CommandExecutor } from './command-executor.js';
import { CommandFailureError, OnEnterDepthExceededError } from '../errors/index.js';

export interface OnEnterHopResult {
  fromState: string;
  toState: string;
  transitionUuid: string;
  outcome: 'success' | 'failure';
  commandResults: CommandResult[];
}

export interface OnEnterChainResult {
  finalState: string;
  outcome: 'success' | 'failure';
  hops: OnEnterHopResult[];
}

/**
 * Called after each hop is decided and before the next state's onEnter
 * commands run. The runtime uses it to apply and persist the hop, which also
 * updates `context.context` so the next hop's commands observe the state they
 * are running in.
 */
export type OnEnterHopHandler = (hop: OnEnterHopResult) => Promise<void>;

export class OnEnterExecutor {
  constructor(
    private readonly commandExecutor: CommandExecutor,
    private readonly newUuid: () => string = randomUUID,
  ) {}

  async executeChain(
    definition: WorkflowDefinition,
    startingState: string,
    instanceUuid: string,
    subject: unknown,
    context: WorkflowExecutionContext,
    maxDepth: number,
    onHop?: OnEnterHopHandler,
  ): Promise<OnEnterChainResult> {
    const hops: OnEnterHopResult[] = [];
    const recordHop = async (hop: OnEnterHopResult): Promise<void> => {
      hops.push(hop);
      await onHop?.(hop);
    };
    let currentState = startingState;
    let depth = 0;
    let predecessor: string | null = context.fromState;
    let currentEntryUuid: string = context.transitionUuid;
    let chainOutcome: 'success' | 'failure' = 'success';

    while (true) {
      const stateDef = definition.states[currentState];
      if (!stateDef?.onEnter) break;

      depth++;
      if (depth > maxDepth) {
        throw new OnEnterDepthExceededError(instanceUuid, currentState, maxDepth);
      }

      const onEnter = stateDef.onEnter;
      const fromState = currentState;

      // Commands for THIS entry share the entry UUID (first iteration uses caller's UUID)
      const hopContext: WorkflowExecutionContext = {
        ...context,
        fromState: predecessor,
        toState: currentState,
        transitionUuid: currentEntryUuid,
        eventName: 'onEnter',
        ...(context.timeout && {
          timeout: {
            ...context.timeout,
            idempotencyKey: `${context.timeout.idempotencyKey}:onEnter:${depth}`,
          },
        }),
      };

      const commands = onEnter.commands ?? [];
      const commandExecResult = await this.commandExecutor.execute(commands, subject, hopContext);

      const outcome = commandExecResult.outcome;

      if (outcome === 'failure') {
        if (onEnter.errorState) {
          const errorEntryUuid = this.newUuid();
          await recordHop({
            fromState,
            toState: onEnter.errorState,
            transitionUuid: errorEntryUuid,
            outcome: 'failure',
            commandResults: commandExecResult.commandResults,
          });
          chainOutcome = 'failure';
          predecessor = currentState;
          currentState = onEnter.errorState;
          currentEntryUuid = errorEntryUuid;
          continue;
        }
        const failedResult =
          commandExecResult.commandResults[commandExecResult.commandResults.length - 1];
        const failedCommandName = commands[commandExecResult.commandResults.length - 1].name;
        throw new CommandFailureError(instanceUuid, 'onEnter', failedCommandName, failedResult);
      }

      if (onEnter.targetState) {
        const nextEntryUuid = this.newUuid();
        await recordHop({
          fromState,
          toState: onEnter.targetState,
          transitionUuid: nextEntryUuid,
          outcome: 'success',
          commandResults: commandExecResult.commandResults,
        });
        predecessor = currentState;
        currentState = onEnter.targetState;
        currentEntryUuid = nextEntryUuid;
        continue;
      }

      if (commandExecResult.commandResults.length > 0) {
        await recordHop({
          fromState,
          toState: currentState,
          transitionUuid: currentEntryUuid,
          outcome: 'success',
          commandResults: commandExecResult.commandResults,
        });
      }
      break;
    }

    return { finalState: currentState, outcome: chainOutcome, hops };
  }
}
