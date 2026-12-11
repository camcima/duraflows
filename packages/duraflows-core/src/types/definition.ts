export interface WorkflowDefinition<TState extends string = string> {
  name: string;
  /**
   * Explicit definition version. Defaults to 1 when omitted. Must be a
   * positive safe integer. Bump it whenever the definition's content changes;
   * `WorkflowRuntime.initialize()` enforces this against the definition store.
   */
  version?: number;
  /**
   * Which definition governs existing instances. `"pinned"` (the default):
   * each instance executes the version it was stamped with, loaded from the
   * definition store. `"latest"`: every instance executes this definition,
   * and one whose current state it lacks fails with
   * `IncompatibleDefinitionError`. Both apply to instances stamped with a
   * version, with a definition store configured; legacy unstamped instances
   * (`definitionVersion: null`) and runtimes without a definition store simply
   * run the latest definition. The latest registered definition's policy
   * governs all instances of the workflow. Excluded from the content hash.
   */
  versionPolicy?: 'pinned' | 'latest';
  initialState: TState;
  states: Record<TState, WorkflowStateDefinition<TState>>;
}

export interface WorkflowStateDefinition<TState extends string = string> {
  context?: Record<string, unknown>;
  events?: Record<string, WorkflowEventDefinition<TState>>;
  onEnter?: WorkflowOnEnterDefinition<TState>;
  metadata?: Record<string, unknown>;
}

export interface WorkflowOnEnterDefinition<TState extends string = string> {
  targetState?: TState;
  errorState?: TState;
  commands?: WorkflowCommandRef[];
  metadata?: Record<string, unknown>;
}

export interface WorkflowEventDefinition<TState extends string = string> {
  guard?: WorkflowGuardRef;
  targetState?: TState;
  errorState?: TState;
  commands?: WorkflowCommandRef[];
  timeout?: WorkflowTimeoutDefinition;
  metadata?: Record<string, unknown>;
}

export interface WorkflowCommandRef {
  name: string;
  /** Durable execution only: commit database writes with this command's checkpoint. */
  transactional?: boolean;
  metadata?: Record<string, unknown>;
}

export interface WorkflowGuardRef {
  name: string;
  metadata?: Record<string, unknown>;
}

/**
 * A timeout's duration: the sum of the fields given. Each must be a positive
 * finite number (fractions allowed), and the total at most `MAX_TIMEOUT_MS`
 * (1e15 ms, about 31,700 years), so the computed deadline is always a valid
 * `Date`.
 */
export interface WorkflowTimeoutDefinition {
  afterMinutes?: number;
  afterHours?: number;
  afterDays?: number;
}
