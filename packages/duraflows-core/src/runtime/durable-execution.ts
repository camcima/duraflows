import { sanitizeDiagnostic } from './sanitize-diagnostic.js';
import { MAX_TIMEOUT_DESCRIPTION, MAX_TIMEOUT_MS } from '../util/duration.js';
import { extractErrorMessage } from './error-message.js';
import { createHash, randomUUID } from 'node:crypto';
import type { WorkflowDefinition, WorkflowCommandRef } from '../types/definition.js';
import type {
  CommandResult,
  WorkflowExecutionContext,
  WorkflowInstance,
} from '../types/runtime.js';
import type {
  WorkflowClock,
  WorkflowHistoryStore,
  WorkflowInstanceStore,
  WorkflowTransactionRunner,
} from '../types/persistence.js';
import type {
  DurableExecutionOptions,
  DurableExecutionRef,
  DurableWorkflowExecution,
  EnqueueWorkflowEventInput,
  ProcessPendingExecutionsInput,
  ProcessPendingExecutionsResult,
  WorkflowExecutionStore,
} from '../types/durable.js';
import type { WorkflowCommandRegistry } from '../registry/command-registry.js';
import type { WorkflowGuardRegistry } from '../registry/guard-registry.js';
import type { StateEnterEvent } from '../types/observer.js';
import { CommandExecutor } from '../execution/command-executor.js';
import { contextLeftBy, replaceContents, unstorableOutput } from '../execution/command-output.js';
import { EventExecutor, staysInState } from '../execution/event-executor.js';
import { OnEnterExecutor } from '../execution/on-enter-executor.js';
import { WorkflowCompiler } from '../compilation/workflow-compiler.js';
import { TimeoutResolver } from '../execution/timeout-resolver.js';
import { deepFreeze } from '../util/deep-freeze.js';
import { assertPositiveSafeInteger } from '../util/assert.js';
import { assertIdempotencyIdentifier, assertJsonValue } from '../util/storable-input.js';
import { buildStateEnterEvent } from './state-enter-event.js';
import { lockUnlessBusy } from './lock-unless-busy.js';
import { referencedNames } from './definition-executability.js';
import {
  CommandFailureError,
  describeThrown,
  ExecutionLeaseLostError,
  IdempotencyConflictError,
  InvalidArgumentError,
  DurableExecutionNotFoundError,
  DurableExecutionStateError,
  InvalidEventError,
  OnEnterDepthExceededError,
  WorkflowError,
  WorkflowInstanceBusyError,
  WorkflowInstanceNotFoundError,
} from '../errors/index.js';

interface Dependencies {
  store: WorkflowExecutionStore;
  instanceStore: WorkflowInstanceStore;
  historyStore: WorkflowHistoryStore;
  transactionRunner: WorkflowTransactionRunner;
  commandRegistry: WorkflowCommandRegistry;
  guardRegistry?: WorkflowGuardRegistry;
  clock: WorkflowClock;
  maxOnEnterDepth: number;
  options?: DurableExecutionOptions;
  initialize(): Promise<void>;
  resolve(instance: WorkflowInstance): Promise<WorkflowDefinition>;
  runWithObservers<T>(work: (events: StateEnterEvent[]) => Promise<T>): Promise<T>;
}

function snapshot<T>(value: T): T {
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch (error) {
    throw new WorkflowError('Durable execution values must be JSON-serializable', error);
  }
}

function subjectSnapshot(subject: unknown): unknown {
  return subject === undefined ? undefined : deepFreeze(snapshot(subject));
}

function identity(input: EnqueueWorkflowEventInput): void {
  assertIdempotencyIdentifier(input.idempotencyKey, 'idempotencyKey');
  if (input.idempotencyFingerprint !== undefined)
    assertIdempotencyIdentifier(input.idempotencyFingerprint, 'idempotencyFingerprint');
}

function transitionUuid(uuid: string, hop: number): string {
  const hex = createHash('sha256').update(`${uuid}:${hop}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Thrown after `owned()` has committed a drifted execution as `parked`: the
 * instance changed outside this execution, so the worker must stop without
 * further writes. It reaches a command only through `heartbeat()`.
 */
class ExecutionParkedError extends WorkflowError {}

/**
 * A command completed but its checkpoint cannot be stored. Retrying would only re-run the command,
 * so the attempt rolls back and the execution parks with this diagnostic instead.
 */
class UnstorableCheckpointError extends WorkflowError {}

function assertStorableCheckpoint(
  name: string,
  result: CommandResult,
  context: Record<string, unknown>,
): void {
  const problem =
    unstorableOutput(name, 'result', result) ?? unstorableOutput(name, 'context', context);
  if (problem !== undefined) throw new UnstorableCheckpointError(problem);
}

/**
 * Whether planning failed on what the journal already records (an unrouted
 * business failure) or on the definition itself. Replay is deterministic, so
 * every later attempt would fail the same way.
 */
function isFinalPlanFailure(error: unknown): error is WorkflowError {
  return error instanceof CommandFailureError || error instanceof OnEnterDepthExceededError;
}

function driftDiagnostic(execution: DurableWorkflowExecution, instance: WorkflowInstance): string {
  return sanitizeDiagnostic(
    `Instance changed during durable execution (expected version ${execution.instanceVersion}, found ${instance.version})`,
  );
}

class PendingCommand extends Error {
  constructor(
    readonly ref: WorkflowCommandRef,
    readonly context: WorkflowExecutionContext,
  ) {
    super('Command needs execution');
  }
}

/** Reconstructs the declarative plan using recorded results; never calls a registered handler. */
class JournalExecutor extends CommandExecutor {
  private cursor = 0;
  constructor(
    registry: WorkflowCommandRegistry,
    private readonly execution: DurableWorkflowExecution,
  ) {
    super(registry);
  }
  // oxlint-disable-next-line typescript/require-await -- overrides an async base method; a throw must surface as a rejection
  override async execute(
    commands: WorkflowCommandRef[],
    _subject: unknown,
    context: WorkflowExecutionContext,
  ) {
    const results: CommandResult[] = [];
    for (const ref of commands) {
      const checkpoint = this.execution.journal[this.cursor++];
      if (!checkpoint)
        throw new PendingCommand(ref, {
          ...context,
          context: snapshot(context.context),
          commandMetadata: deepFreeze(snapshot(ref.metadata ?? {})),
        });
      replaceContents(context.context, snapshot(checkpoint.context));
      results.push(checkpoint.result);
      if (!checkpoint.result.ok && !this.execution.bestEffortCommands.includes(ref.name))
        return { outcome: 'failure' as const, commandResults: results };
    }
    return { outcome: 'success' as const, commandResults: results };
  }
}

interface Hop {
  fromState: string;
  toState: string;
  transitionUuid: string;
  eventName: string;
  outcome: 'success' | 'failure';
  commandResults: CommandResult[];
  context: Record<string, unknown>;
}
interface Plan {
  hops: Hop[];
  outcome: 'success' | 'failure';
  toState: string;
}

/** Internal engine used by WorkflowRuntime; all mutable ownership decisions hold the instance lock. */
export class DurableExecutionRunner {
  private readonly policy: Required<DurableExecutionOptions>;
  constructor(private readonly deps: Dependencies) {
    this.policy = {
      leaseDurationMs: 30_000,
      initialDelayMs: 1_000,
      maxDelayMs: 3_600_000,
      maxAttempts: 10,
      ...deps.options,
    };
    for (const [key, value] of Object.entries(this.policy)) assertPositiveSafeInteger(value, key);
    // Lease expiry and retry times are `now + value`; above MAX_TIMEOUT_MS that can leave the Date range,
    // and toISOString() would throw while claiming or recording a failure.
    for (const key of ['leaseDurationMs', 'initialDelayMs', 'maxDelayMs'] as const) {
      if (this.policy[key] > MAX_TIMEOUT_MS)
        throw new InvalidArgumentError(
          `durableExecution.${key} must not exceed ${MAX_TIMEOUT_DESCRIPTION}, got ${this.policy[key]}`,
        );
    }
    if (this.policy.maxDelayMs < this.policy.initialDelayMs)
      throw new InvalidArgumentError('maxDelayMs must be at least initialDelayMs');
  }

  async enqueue(input: EnqueueWorkflowEventInput): Promise<DurableWorkflowExecution> {
    identity(input);
    // Reject lossy inputs rather than silently dropping functions, undefined, Dates or class state,
    // and strings jsonb cannot store, before anything is written.
    assertJsonValue(input.subject ?? null, 'subject');
    assertJsonValue(input.triggerMetadata ?? {}, 'triggerMetadata');
    input = snapshot(input);
    await this.deps.initialize();
    return this.deps.runWithObservers(async () => {
      const instance = await this.deps.instanceStore.lockByUuid(input.workflowInstanceUuid);
      if (!instance) throw new WorkflowInstanceNotFoundError(input.workflowInstanceUuid);
      const existing = await this.deps.store.findByKey(instance.uuid, input.idempotencyKey);
      if (existing) {
        if (
          existing.eventName !== input.eventName ||
          existing.idempotencyFingerprint !== input.idempotencyFingerprint
        )
          throw new IdempotencyConflictError(instance.uuid);
        return existing;
      }
      if (await this.deps.store.findActive(instance.uuid))
        throw new WorkflowInstanceBusyError(instance.uuid);
      const definition = snapshot(await this.deps.resolve(instance));
      const state = Object.hasOwn(definition.states, instance.currentState)
        ? definition.states[instance.currentState]
        : undefined;
      if (!state?.events || !Object.hasOwn(state.events, input.eventName))
        throw new InvalidEventError(instance.uuid, instance.currentState, input.eventName);
      const event = state.events[input.eventName];
      const now = this.deps.clock.now().toISOString();
      const execution: DurableWorkflowExecution = {
        uuid: randomUUID(),
        workflowInstanceUuid: instance.uuid,
        workflowName: instance.workflowName,
        eventName: input.eventName,
        idempotencyKey: input.idempotencyKey,
        idempotencyFingerprint: input.idempotencyFingerprint,
        status: 'pending',
        revision: 0,
        definition,
        bestEffortCommands: referencedNames(definition).commands.filter(
          (name) => this.deps.commandRegistry.get(name).bestEffort,
        ),
        instanceVersion: instance.version,
        fromState: instance.currentState,
        initialContext: snapshot(instance.context),
        metadata: snapshot(instance.metadata),
        subject: input.subject,
        triggerMetadata: input.triggerMetadata ?? {},
        journal: [],
        result: null,
        attempts: 0,
        lastError: null,
        availableAt: now,
        leaseToken: null,
        leaseUntil: null,
        createdAt: now,
        updatedAt: now,
        policy: this.policy,
        maxOnEnterDepth: this.deps.maxOnEnterDepth,
      };
      if (event.guard) {
        if (!this.deps.guardRegistry)
          throw new WorkflowError('Durable event requires a guard registry');
        const passed = await this.deps.guardRegistry
          .get(event.guard.name)
          .evaluate(subjectSnapshot(input.subject), {
            ...this.context(execution),
            toState: event.targetState ?? instance.currentState,
            context: deepFreeze(snapshot(instance.context)),
            commandMetadata: deepFreeze(snapshot(event.guard.metadata ?? {})),
          });
        if (!passed) {
          execution.rejectedBy = event.guard.name;
          const historyUuid = await this.deps.historyStore.append({
            workflowInstanceUuid: instance.uuid,
            fromState: instance.currentState,
            toState: instance.currentState,
            eventName: input.eventName,
            outcome: 'guard-rejected',
            rejectedBy: event.guard.name,
            commandResultsJson: [],
            triggerMetadata: execution.triggerMetadata,
            definitionVersion: definition.version ?? 1,
          });
          execution.status = 'completed';
          execution.result = {
            outcome: 'guard-rejected',
            fromState: instance.currentState,
            toState: instance.currentState,
            commandResults: [],
            historyUuid,
            rejectedBy: event.guard.name,
          };
        }
      }
      await this.deps.store.create(execution);
      return snapshot(execution);
    });
  }

  async process(
    input: ProcessPendingExecutionsInput = {},
  ): Promise<ProcessPendingExecutionsResult> {
    if (
      !this.deps.transactionRunner.isTransactionActive ||
      this.deps.transactionRunner.isTransactionActive()
    )
      throw new WorkflowError(
        'Durable workers require ambient-transaction detection and must run outside a transaction',
      );
    const limit = input.limit ?? 100;
    assertPositiveSafeInteger(limit, 'limit');
    const result: ProcessPendingExecutionsResult = {
      processed: 0,
      completed: [],
      progressed: [],
      retrying: [],
      parked: [],
      skipped: [],
      failed: [],
    };
    const { store, clock } = this.deps;
    const candidates: DurableExecutionRef[] = store.findDueRefs
      ? await store.findDueRefs(limit, clock.now())
      : await store.findDue(limit, clock.now());
    for (const candidate of candidates) {
      let claimed: DurableWorkflowExecution | null = null;
      try {
        claimed = await this.claim(candidate);
        if (!claimed) {
          result.skipped.push(candidate.uuid);
          continue;
        }
        result.processed++;
        if (claimed.status === 'parked') {
          result.parked.push(claimed.uuid);
          continue;
        }
        let plan: Plan | PendingCommand;
        try {
          plan = await this.plan(claimed);
        } catch (error) {
          if (isFinalPlanFailure(error)) {
            const diagnostic = sanitizeDiagnostic(describeThrown(error));
            await this.owned(claimed, (current) => this.park(current, diagnostic));
            result.parked.push(claimed.uuid);
            continue;
          }
          if (!(error instanceof PendingCommand)) throw error;
          plan = error;
        }
        if (!(plan instanceof PendingCommand)) {
          const finished = plan;
          await this.owned(claimed, (current, instance, events) =>
            this.finish(current, instance, finished, events),
          );
          result.completed.push(claimed.uuid);
          continue;
        }
        const pending = plan;
        let status: DurableWorkflowExecution['status'];
        if (pending.ref.transactional) {
          status = await this.owned(claimed, async (current, instance, events) => {
            const completed = await this.invoke(claimed!, pending);
            return this.checkpoint(
              (await this.deps.store.findByUuid(current.uuid))!,
              instance,
              completed,
              pending,
              events,
            );
          });
        } else {
          const completed = await this.invoke(claimed, pending);
          status = await this.owned(claimed, (current, instance, events) =>
            this.checkpoint(current, instance, completed, pending, events),
          );
        }
        if (status === 'completed') result.completed.push(claimed.uuid);
        else if (status === 'parked') result.parked.push(claimed.uuid);
        else result.progressed.push(claimed.uuid);
      } catch (error) {
        if (error instanceof ExecutionLeaseLostError) {
          result.skipped.push(candidate.uuid);
          continue;
        }
        if (error instanceof ExecutionParkedError) {
          result.parked.push(candidate.uuid);
          continue;
        }
        if (!claimed) {
          result.failed.push({
            uuid: candidate.uuid,
            error: sanitizeDiagnostic(describeThrown(error)),
          });
          continue;
        }
        try {
          const status = await this.owned(claimed, async (current) => {
            if (error instanceof UnstorableCheckpointError) {
              // Retrying cannot make the checkpoint storable; it would only re-run the command.
              await this.park(current, error.message);
              return current.status;
            }
            current.lastError = sanitizeDiagnostic(describeThrown(error));
            current.status = current.attempts >= current.policy.maxAttempts ? 'parked' : 'pending';
            const delay = Math.min(
              current.policy.maxDelayMs,
              current.policy.initialDelayMs * 2 ** Math.min(current.attempts - 1, 52),
            );
            current.availableAt = new Date(this.deps.clock.now().getTime() + delay).toISOString();
            current.leaseToken = null;
            current.leaseUntil = null;
            await this.save(current);
            return current.status;
          });
          result[status === 'parked' ? 'parked' : 'retrying'].push(claimed.uuid);
        } catch (failure) {
          if (failure instanceof ExecutionParkedError) result.parked.push(candidate.uuid);
          else
            result.failed.push({
              uuid: candidate.uuid,
              error: sanitizeDiagnostic(describeThrown(failure)),
            });
        }
      }
    }
    return result;
  }

  async control(uuid: string, action: 'retry' | 'cancel'): Promise<DurableWorkflowExecution> {
    const hint = await this.deps.store.findByUuid(uuid);
    if (!hint) throw new DurableExecutionNotFoundError(uuid);
    return this.deps.transactionRunner.runInTransaction(async () => {
      await this.deps.instanceStore.lockByUuid(hint.workflowInstanceUuid);
      const current = await this.deps.store.findByUuid(uuid);
      if (!current) throw new DurableExecutionNotFoundError(uuid);
      if (action === 'retry') {
        if (current.status !== 'parked')
          throw new DurableExecutionStateError(
            uuid,
            current.status,
            'Only parked executions can be retried',
          );
        if (await this.failedForGood(current))
          throw new DurableExecutionStateError(
            uuid,
            current.status,
            'The recorded outcome is final, so this execution cannot succeed on a retry; cancel it to release the instance',
          );
        current.status = 'pending';
        current.attempts = 0;
        current.availableAt = this.deps.clock.now().toISOString();
      } else {
        if (
          current.status === 'completed' ||
          current.status === 'cancelled' ||
          (current.leaseUntil !== null && new Date(current.leaseUntil) > this.deps.clock.now())
        )
          throw new DurableExecutionStateError(
            uuid,
            current.status,
            'Cannot cancel a completed or actively leased execution',
          );
        current.status = 'cancelled';
      }
      current.leaseToken = null;
      current.leaseUntil = null;
      await this.save(current);
      return current;
    });
  }

  private async failedForGood(execution: DurableWorkflowExecution): Promise<boolean> {
    try {
      await this.plan(execution);
      return false;
    } catch (error) {
      return isFinalPlanFailure(error);
    }
  }

  private async claim(hint: DurableExecutionRef): Promise<DurableWorkflowExecution | null> {
    return this.deps.transactionRunner.runInTransaction(async () => {
      const instance = await lockUnlessBusy(this.deps.instanceStore, hint.workflowInstanceUuid);
      if (!instance) return null;
      const current = await this.deps.store.findByUuid(hint.uuid);
      const now = this.deps.clock.now();
      if (
        !current ||
        !['pending', 'running'].includes(current.status) ||
        new Date(current.availableAt) > now ||
        (current.leaseUntil !== null && new Date(current.leaseUntil) > now)
      )
        return null;
      if (current.attempts >= current.policy.maxAttempts) {
        await this.park(current, 'Command lease expired at the attempt limit');
        return current;
      }
      // Version drift (an out-of-band write) can never succeed on retry, so park it in this
      // transaction instead of rolling back and leaving it at the front of every batch.
      if (instance.version !== current.instanceVersion) {
        await this.park(current, driftDiagnostic(current, instance));
        return current;
      }
      current.status = 'running';
      current.leaseToken = randomUUID();
      current.leaseUntil = new Date(now.getTime() + current.policy.leaseDurationMs).toISOString();
      current.attempts++;
      await this.save(current);
      return current;
    });
  }

  private async owned<T>(
    claim: DurableWorkflowExecution,
    work: (
      current: DurableWorkflowExecution,
      instance: WorkflowInstance,
      events: StateEnterEvent[],
    ) => Promise<T>,
  ): Promise<T> {
    // A heartbeat from a transactional command is nested in that command's checkpoint
    // transaction, which the thrown error rolls back, so it cannot commit a park and fails
    // closed instead. process() has already required ambient-transaction detection.
    const nested = this.deps.transactionRunner.isTransactionActive!();
    const drift = { parked: false, diagnostic: '' };
    const value = await this.deps.runWithObservers(async (events): Promise<T | undefined> => {
      const instance = await this.deps.instanceStore.lockByUuid(claim.workflowInstanceUuid);
      const current = await this.deps.store.findByUuid(claim.uuid);
      if (
        !instance ||
        !current ||
        current.status !== 'running' ||
        current.leaseToken !== claim.leaseToken ||
        current.leaseUntil === null ||
        new Date(current.leaseUntil) <= this.deps.clock.now()
      )
        throw new ExecutionLeaseLostError();
      if (instance.version !== current.instanceVersion) {
        // The lease still fences the row and the instance lock is held, so parking is safe;
        // it must commit, so the stop signal is thrown only after the transaction.
        drift.diagnostic = driftDiagnostic(current, instance);
        if (nested) throw new WorkflowError(drift.diagnostic);
        await this.park(current, drift.diagnostic);
        drift.parked = true;
        return undefined;
      }
      return work(current, instance, events);
    });
    if (drift.parked) throw new ExecutionParkedError(drift.diagnostic);
    return value as T;
  }

  private async park(current: DurableWorkflowExecution, diagnostic: string): Promise<void> {
    current.status = 'parked';
    current.lastError = diagnostic;
    current.leaseToken = null;
    current.leaseUntil = null;
    await this.save(current);
  }

  private async invoke(
    claim: DurableWorkflowExecution,
    pending: PendingCommand,
  ): Promise<CommandResult> {
    const command = this.deps.commandRegistry.get(pending.ref.name);
    const commandId = String(claim.journal.length);
    const context: WorkflowExecutionContext = {
      ...pending.context,
      durable: {
        executionUuid: claim.uuid,
        commandId,
        idempotencyKey: `${claim.uuid}:${commandId}`,
        attempt: claim.attempts,
        heartbeat: async () => {
          await this.owned(claim, async (current) => {
            current.leaseUntil = new Date(
              this.deps.clock.now().getTime() + current.policy.leaseDurationMs,
            ).toISOString();
            await this.save(current);
          });
        },
      },
    };
    const bestEffort = claim.bestEffortCommands.includes(pending.ref.name);
    const execute = async () => command.execute(subjectSnapshot(claim.subject), context);
    let result: CommandResult;
    try {
      // A transactional command shares its checkpoint's transaction: a savepoint keeps a
      // best-effort failure from aborting it. Other commands must run outside a transaction.
      result =
        bestEffort && pending.ref.transactional
          ? await this.deps.transactionRunner.runInTransaction(execute)
          : await execute();
    } catch (error) {
      if (!bestEffort) throw error;
      result = {
        ok: false,
        code: 'BEST_EFFORT_THROWN',
        message: sanitizeDiagnostic(describeThrown(error)),
      };
    }
    // The checkpoint reads the context from `pending`.
    try {
      pending.context.context = contextLeftBy(pending.ref.name, context);
    } catch (error) {
      throw new UnstorableCheckpointError(describeThrown(error));
    }
    return result;
  }

  /** Records a command's result and resolves to the execution's status after it. */
  private async checkpoint(
    current: DurableWorkflowExecution,
    instance: WorkflowInstance,
    result: CommandResult,
    pending: PendingCommand,
    events: StateEnterEvent[],
  ): Promise<DurableWorkflowExecution['status']> {
    if (current.leaseUntil === null || new Date(current.leaseUntil) <= this.deps.clock.now())
      throw new ExecutionLeaseLostError();
    if (!result || typeof result.ok !== 'boolean')
      throw new WorkflowError('Command must return a CommandResult');
    assertStorableCheckpoint(pending.ref.name, result, pending.context.context);
    const checkpoint = snapshot({
      id: String(current.journal.length),
      name: pending.ref.name,
      result,
      context: pending.context.context,
      attempts: current.attempts,
      completedAt: this.deps.clock.now().toISOString(),
    });
    current.journal.push(checkpoint);
    current.attempts = 0;
    current.lastError = null;
    let plan: Plan;
    try {
      plan = await this.plan(current);
    } catch (error) {
      if (error instanceof PendingCommand) current.status = 'pending';
      else {
        current.status = 'parked';
        current.lastError = sanitizeDiagnostic(describeThrown(error));
      }
      current.availableAt = this.deps.clock.now().toISOString();
      current.leaseToken = null;
      current.leaseUntil = null;
      await this.save(current);
      return current.status;
    }
    await this.finish(current, instance, plan, events);
    return current.status;
  }

  private context(execution: DurableWorkflowExecution): WorkflowExecutionContext {
    return {
      workflowInstanceUuid: execution.workflowInstanceUuid,
      workflowName: execution.workflowName,
      definitionVersion: execution.definition.version ?? 1,
      eventName: execution.eventName,
      context: snapshot(execution.initialContext),
      metadata: deepFreeze(snapshot(execution.metadata)),
      commandMetadata: deepFreeze({}),
      triggerMetadata: deepFreeze(snapshot(execution.triggerMetadata)),
      now: new Date(execution.createdAt),
      fromState: execution.fromState,
      toState: execution.fromState,
      transitionUuid: transitionUuid(execution.uuid, 0),
    };
  }

  private async plan(execution: DurableWorkflowExecution): Promise<Plan> {
    const definition = snapshot(execution.definition);
    const event = definition.states[execution.fromState].events![execution.eventName];
    delete event.guard; // Evaluated exactly once at acceptance, never during recovery.
    const commands = new JournalExecutor(this.deps.commandRegistry, execution);
    const context = {
      ...this.context(execution),
      toState: event.targetState ?? execution.fromState,
    };
    const result = await new EventExecutor(commands).execute(
      new WorkflowCompiler().compile(definition),
      execution.fromState,
      execution.eventName,
      execution.workflowInstanceUuid,
      execution.subject,
      context,
    );
    const hops: Hop[] = [];
    const record = (hop: Omit<Hop, 'context'>, applyContext: boolean) => {
      context.context = {
        ...context.context,
        ...(applyContext ? snapshot(definition.states[hop.toState].context ?? {}) : {}),
      };
      hops.push({ ...hop, context: snapshot(context.context) });
    };
    record(
      {
        fromState: result.fromState,
        toState: result.toState,
        outcome: result.outcome as 'success' | 'failure',
        commandResults: result.commandResults,
        transitionUuid: context.transitionUuid,
        eventName: execution.eventName,
      },
      !staysInState(event, result.outcome),
    );
    let counter = 1;
    const chain = await new OnEnterExecutor(commands, () =>
      transitionUuid(execution.uuid, counter++),
    ).executeChain(
      definition,
      result.toState,
      execution.workflowInstanceUuid,
      execution.subject,
      context,
      execution.maxOnEnterDepth,
      // oxlint-disable-next-line typescript/require-await -- the hop callback is typed to return a Promise; nothing to await
      async (hop) => {
        record({ ...hop, eventName: 'onEnter' }, hop.fromState !== hop.toState);
      },
    );
    return {
      hops,
      toState: chain.finalState,
      outcome: result.outcome === 'failure' || chain.outcome === 'failure' ? 'failure' : 'success',
    };
  }

  private async finish(
    current: DurableWorkflowExecution,
    instance: WorkflowInstance,
    plan: Plan,
    events: StateEnterEvent[],
  ): Promise<void> {
    let historyUuid = '';
    for (const hop of plan.hops) {
      const now = this.deps.clock.now();
      instance.currentState = hop.toState;
      instance.context = hop.context;
      instance.version++;
      instance.definitionVersion = current.definition.version ?? 1;
      instance.updatedAt = now;
      instance.lastTransitionAt = now;
      instance.timeoutRetry = null;
      instance.expiresAt = new TimeoutResolver().computeDeadline(
        current.definition,
        hop.toState,
        now,
      );
      await this.deps.instanceStore.update(instance);
      const triggerMetadata =
        hop.eventName === 'onEnter' ? { source: 'onEnter' } : current.triggerMetadata;
      historyUuid = await this.deps.historyStore.append({
        workflowInstanceUuid: instance.uuid,
        fromState: hop.fromState,
        toState: hop.toState,
        eventName: hop.eventName,
        outcome: hop.outcome,
        errorMessage: extractErrorMessage(hop.outcome, hop.commandResults),
        commandResultsJson: hop.commandResults,
        triggerMetadata,
        definitionVersion: instance.definitionVersion,
      });
      events.push(
        buildStateEnterEvent(instance, {
          fromState: hop.fromState,
          toState: hop.toState,
          transitionUuid: hop.transitionUuid,
          triggerEvent: hop.eventName,
          triggerMetadata,
          occurredAt: now,
        }),
      );
    }
    current.status = 'completed';
    current.leaseToken = null;
    current.leaseUntil = null;
    current.result = {
      outcome: plan.outcome,
      fromState: current.fromState,
      toState: plan.toState,
      commandResults: current.journal.map((entry) => entry.result),
      historyUuid,
    };
    await this.save(current);
  }

  private async save(execution: DurableWorkflowExecution): Promise<void> {
    execution.revision++;
    execution.updatedAt = this.deps.clock.now().toISOString();
    await this.deps.store.update(execution);
  }
}
