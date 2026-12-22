import type {
  WorkflowDefinition,
  WorkflowEventDefinition,
  WorkflowOnEnterDefinition,
  WorkflowTimeoutDefinition,
} from '../types/definition.js';
import { MAX_TIMEOUT_DESCRIPTION, MAX_TIMEOUT_MS, timeoutDurationMs } from '../util/duration.js';

export { MAX_TIMEOUT_MS } from '../util/duration.js';

export interface ValidationError {
  path: string;
  message: string;
  /** `"unknown-property"`: a warning about a property this library ignores, likely a typo. */
  code?: 'unknown-property';
}

export interface ValidationResult {
  valid: boolean;
  errors: ValidationError[];
  warnings?: ValidationError[];
}

export interface WorkflowValidationOptions {
  knownCommandNames?: Set<string>;
  knownGuardNames?: Set<string>;
}

/**
 * Whether `name` is a state the definition itself declares. An own-property
 * check, so inherited Object.prototype members ("toString", "constructor", ...)
 * never pass for a state.
 */
function hasState(definition: WorkflowDefinition, name: string): boolean {
  return Object.hasOwn(definition.states, name);
}

const KNOWN_PROPERTIES = {
  workflow: ['name', 'version', 'versionPolicy', 'initialState', 'states'],
  state: ['context', 'events', 'onEnter', 'metadata'],
  onEnter: ['targetState', 'errorState', 'commands', 'metadata'],
  event: ['guard', 'targetState', 'errorState', 'commands', 'timeout', 'metadata'],
  command: ['name', 'transactional', 'metadata'],
  guard: ['name', 'metadata'],
  timeout: ['afterMinutes', 'afterHours', 'afterDays'],
} as const;

/**
 * Warns about properties nothing reads. TypeScript catches them in object
 * literals but not in definitions loaded from JSON, where a misspelled
 * `guard` leaves its event unguarded.
 */
function warnUnknownProperties(
  value: object,
  kind: keyof typeof KNOWN_PROPERTIES,
  path: string,
  warnings: ValidationError[],
): void {
  const known: readonly string[] = KNOWN_PROPERTIES[kind];
  for (const key of Object.keys(value)) {
    if (known.includes(key)) continue;
    warnings.push({
      path: path === '' ? key : `${path}.${key}`,
      message: `Unknown property "${key}" is ignored`,
      code: 'unknown-property',
    });
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** A plain object: not `null`, not an array, not a primitive. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Structural and referential validation of a workflow definition. Total: any
 * input, including malformed JSON read back from a definition store, yields a
 * `ValidationResult` rather than a thrown `TypeError`.
 */
export class WorkflowValidator {
  validate(definition: WorkflowDefinition, options?: WorkflowValidationOptions): ValidationResult {
    const errors: ValidationError[] = [];
    const warnings: ValidationError[] = [];

    if (!isRecord(definition)) {
      return {
        valid: false,
        errors: [{ path: '', message: 'Workflow definition must be an object' }],
        warnings,
      };
    }

    warnUnknownProperties(definition, 'workflow', '', warnings);

    if (!isNonEmptyString(definition.name)) {
      errors.push({ path: 'name', message: 'Workflow name must be a non-empty string' });
    }

    if (!isRecord(definition.states)) {
      errors.push({ path: 'states', message: 'states must be an object' });
      return { valid: false, errors, warnings };
    }

    const stateNames = Object.keys(definition.states);
    if (stateNames.length === 0) {
      errors.push({ path: 'states', message: 'Workflow must have at least one state' });
    }

    if (!hasState(definition, definition.initialState)) {
      errors.push({
        path: 'initialState',
        message: `Initial state "${definition.initialState}" does not exist in states`,
      });
    }

    for (const stateName of stateNames) {
      const state: unknown = definition.states[stateName];
      const statePath = `states.${stateName}`;
      if (!isRecord(state)) {
        errors.push({ path: statePath, message: 'State definition must be an object' });
        continue;
      }
      warnUnknownProperties(state, 'state', statePath, warnings);

      // Validate onEnter
      if (state.onEnter != null && !isRecord(state.onEnter)) {
        errors.push({ path: `${statePath}.onEnter`, message: 'onEnter must be an object' });
      } else if (state.onEnter) {
        const onEnter = state.onEnter as WorkflowOnEnterDefinition;
        const onEnterPath = `${statePath}.onEnter`;
        warnUnknownProperties(onEnter, 'onEnter', onEnterPath, warnings);

        if (onEnter.targetState && !hasState(definition, onEnter.targetState)) {
          errors.push({
            path: `${onEnterPath}.targetState`,
            message: `Target state "${onEnter.targetState}" does not exist in states`,
          });
        }

        if (onEnter.errorState && !hasState(definition, onEnter.errorState)) {
          errors.push({
            path: `${onEnterPath}.errorState`,
            message: `Error state "${onEnter.errorState}" does not exist in states`,
          });
        }

        this.validateCommandRefs(
          onEnter.commands,
          `${onEnterPath}.commands`,
          errors,
          warnings,
          options,
        );
      }

      if (state.events == null) continue;
      if (!isRecord(state.events)) {
        errors.push({ path: `${statePath}.events`, message: 'events must be an object' });
        continue;
      }

      let timeoutCount = 0;
      const eventNames = Object.keys(state.events);

      for (const eventName of eventNames) {
        const rawEvent: unknown = state.events[eventName];
        const eventPath = `${statePath}.events.${eventName}`;

        // Reserved for system events (e.g. the "$migrated" history rows of the
        // planned migration API), so user events can never collide with them.
        if (eventName.startsWith('$')) {
          errors.push({ path: eventPath, message: 'Event names starting with "$" are reserved' });
        }

        if (!isRecord(rawEvent)) {
          errors.push({ path: eventPath, message: 'Event definition must be an object' });
          continue;
        }
        const event = rawEvent as WorkflowEventDefinition;
        warnUnknownProperties(event, 'event', eventPath, warnings);

        // An event must do something: transition state, route on error, or run commands.
        // A completely empty event is a declarative no-op and is rejected.
        if (
          !event.targetState &&
          !event.errorState &&
          (!event.commands || event.commands.length === 0)
        ) {
          errors.push({
            path: eventPath,
            message: 'Event must define at least one of: targetState, errorState, or commands',
          });
        }

        if (event.targetState && !hasState(definition, event.targetState)) {
          errors.push({
            path: `${eventPath}.targetState`,
            message: `Target state "${event.targetState}" does not exist in states`,
          });
        }

        if (event.errorState && !hasState(definition, event.errorState)) {
          errors.push({
            path: `${eventPath}.errorState`,
            message: `Error state "${event.errorState}" does not exist in states`,
          });
        }

        this.validateCommandRefs(
          event.commands,
          `${eventPath}.commands`,
          errors,
          warnings,
          options,
        );

        this.validateGuardRef(event.guard, `${eventPath}.guard`, errors, warnings, options);

        if (event.timeout) {
          timeoutCount++;
          const timeoutErrors = this.validateTimeout(event.timeout, `${eventPath}.timeout`);
          errors.push(...timeoutErrors);
          if (isRecord(event.timeout))
            warnUnknownProperties(event.timeout, 'timeout', `${eventPath}.timeout`, warnings);
        }
      }

      if (timeoutCount > 1) {
        errors.push({
          path: statePath,
          message: 'At most one event per state may define a timeout',
        });
      }
    }

    // Validate onEnter cycles
    this.validateOnEnterCycles(definition, errors);

    // Reachability pass: warn about states unreachable from the initial state
    if (hasState(definition, definition.initialState)) {
      const reachable = new Set<string>([definition.initialState]);
      const queue = [definition.initialState];
      while (queue.length > 0) {
        const current = queue.shift()!;
        const state: unknown = definition.states[current];
        if (!isRecord(state)) continue;
        const targets: unknown[] = [];
        if (isRecord(state.onEnter))
          targets.push(state.onEnter.targetState, state.onEnter.errorState);
        for (const event of Object.values(isRecord(state.events) ? state.events : {})) {
          if (isRecord(event)) targets.push(event.targetState, event.errorState);
        }
        for (const target of targets) {
          if (
            typeof target === 'string' &&
            hasState(definition, target) &&
            !reachable.has(target)
          ) {
            reachable.add(target);
            queue.push(target);
          }
        }
      }
      for (const stateName of stateNames) {
        if (!reachable.has(stateName)) {
          warnings.push({
            path: `states.${stateName}`,
            message: `State "${stateName}" is unreachable from initial state "${definition.initialState}"`,
          });
        }
      }
    }

    return { valid: errors.length === 0, errors, warnings };
  }

  /** An event's optional guard. Anything but a usable reference is an error: a guard must fail closed. */
  private validateGuardRef(
    guard: unknown,
    path: string,
    errors: ValidationError[],
    warnings: ValidationError[],
    options: WorkflowValidationOptions | undefined,
  ): void {
    if (guard == null) return;
    if (!isRecord(guard)) {
      errors.push({ path, message: 'Guard reference must be an object' });
      return;
    }
    warnUnknownProperties(guard, 'guard', path, warnings);
    if (!isNonEmptyString(guard.name)) {
      errors.push({ path, message: 'Guard reference must have a non-empty string name' });
    } else if (options?.knownGuardNames && !options.knownGuardNames.has(guard.name)) {
      errors.push({ path, message: `Guard "${guard.name}" is not registered` });
    }
  }

  /** Command references of an event or an onEnter: an optional array of objects. */
  private validateCommandRefs(
    commands: unknown,
    path: string,
    errors: ValidationError[],
    warnings: ValidationError[],
    options: WorkflowValidationOptions | undefined,
  ): void {
    if (commands == null) return;
    if (!Array.isArray(commands)) {
      errors.push({ path, message: 'commands must be an array' });
      return;
    }
    for (let i = 0; i < commands.length; i++) {
      const cmdRef: unknown = commands[i];
      if (!isRecord(cmdRef)) {
        errors.push({ path: `${path}[${i}]`, message: 'Command reference must be an object' });
        continue;
      }
      warnUnknownProperties(cmdRef, 'command', `${path}[${i}]`, warnings);
      if (cmdRef.transactional !== undefined && typeof cmdRef.transactional !== 'boolean')
        errors.push({
          path: `${path}[${i}].transactional`,
          message: 'transactional must be a boolean',
        });
      if (!isNonEmptyString(cmdRef.name)) {
        errors.push({
          path: `${path}[${i}]`,
          message: 'Command reference must have a non-empty string name',
        });
      } else if (options?.knownCommandNames && !options.knownCommandNames.has(cmdRef.name)) {
        errors.push({
          path: `${path}[${i}]`,
          message: `Command "${cmdRef.name}" is not registered`,
        });
      }
    }
  }

  private validateOnEnterCycles(definition: WorkflowDefinition, errors: ValidationError[]): void {
    // Build adjacency list from onEnter targetState and errorState edges
    const edges = new Map<string, string[]>();
    for (const [stateName, state] of Object.entries(definition.states as Record<string, unknown>)) {
      if (!isRecord(state) || !isRecord(state.onEnter)) continue;
      const targets: string[] = [];
      if (typeof state.onEnter.targetState === 'string') targets.push(state.onEnter.targetState);
      if (typeof state.onEnter.errorState === 'string') targets.push(state.onEnter.errorState);
      if (targets.length > 0) edges.set(stateName, targets);
    }

    // DFS cycle detection with path tracking
    const visited = new Set<string>();
    const inStack = new Set<string>();

    const dfs = (node: string, path: string[]): string[] | null => {
      if (inStack.has(node)) {
        // Found cycle — extract the cycle from the path
        const cycleStart = path.indexOf(node);
        return [...path.slice(cycleStart), node];
      }
      if (visited.has(node)) return null;

      visited.add(node);
      inStack.add(node);
      path.push(node);

      const neighbors = edges.get(node) ?? [];
      for (const neighbor of neighbors) {
        const cycle = dfs(neighbor, path);
        if (cycle) return cycle;
      }

      path.pop();
      inStack.delete(node);
      return null;
    };

    for (const startNode of edges.keys()) {
      if (visited.has(startNode)) continue;
      const cycle = dfs(startNode, []);
      if (cycle) {
        errors.push({
          path: 'states',
          message: `Cycle detected in onEnter chain: ${cycle.join(' -> ')}`,
        });
        return; // Report first cycle only
      }
    }
  }

  private validateTimeout(timeout: unknown, path: string): ValidationError[] {
    if (!isRecord(timeout)) return [{ path, message: 'Timeout must be an object' }];
    const errors: ValidationError[] = [];
    const fields: (keyof WorkflowTimeoutDefinition)[] = ['afterMinutes', 'afterHours', 'afterDays'];

    let hasField = false;
    for (const field of fields) {
      const value = timeout[field];
      if (value !== undefined) {
        hasField = true;
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
          errors.push({
            path: `${path}.${field}`,
            message: `Timeout field "${field}" must be a positive finite number`,
          });
        }
      }
    }

    if (!hasField) {
      errors.push({
        path,
        message: 'Timeout must define at least one duration field',
      });
    } else if (errors.length === 0 && timeoutDurationMs(timeout) > MAX_TIMEOUT_MS) {
      // Bounded so `now + duration` is always a valid Date: an Invalid Date
      // deadline would make every write that arms this timeout fail.
      errors.push({ path, message: `Timeout duration must not exceed ${MAX_TIMEOUT_DESCRIPTION}` });
    }

    return errors;
  }
}
