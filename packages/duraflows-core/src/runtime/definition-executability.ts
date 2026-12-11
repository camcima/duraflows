import type { WorkflowDefinition } from '../types/definition.js';
import type {
  StoredWorkflowDefinition,
  WorkflowDefinitionStore,
  WorkflowInstanceStore,
} from '../types/persistence.js';
import type { WorkflowExecutionStore } from '../types/durable.js';
import type { WorkflowDefinitionRegistry } from '../registry/definition-registry.js';
import type { WorkflowCommandRegistry } from '../registry/command-registry.js';
import type { WorkflowGuardRegistry } from '../registry/guard-registry.js';
import { WorkflowValidator } from '../validation/workflow-validator.js';

/** A plain object: not `null`, not an array, not a primitive. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The well-formed `[name, state]` entries; a stored snapshot is untrusted JSON. */
function stateEntries(definition: WorkflowDefinition): [string, Record<string, unknown>][] {
  const states: unknown = definition.states;
  if (!isRecord(states)) return [];
  return Object.entries(states).filter((entry): entry is [string, Record<string, unknown>] =>
    isRecord(entry[1]),
  );
}

/** The command names of a command-reference list, skipping anything malformed. */
function commandNames(commands: unknown): string[] {
  if (!Array.isArray(commands)) return [];
  return commands.flatMap((ref: unknown) =>
    isRecord(ref) && typeof ref.name === 'string' ? [ref.name] : [],
  );
}

/**
 * States an instance never leaves: no events. An onEnter runs only on entry,
 * inside the transition that entered the state, so an instance resting in an
 * event-less state never executes its definition again and is not "active".
 * Total over malformed stored snapshots: a state that is not an object is
 * never terminal, so instances resting in it still count as active.
 */
export function terminalStates(definition: WorkflowDefinition): string[] {
  return stateEntries(definition)
    .filter(([, state]) => Object.keys(isRecord(state.events) ? state.events : {}).length === 0)
    .map(([name]) => name);
}

/**
 * Every command and guard name the definition references, each once, in
 * definition order. Malformed parts of a stored snapshot are skipped.
 */
export function referencedNames(definition: WorkflowDefinition): {
  commands: string[];
  guards: string[];
} {
  const commands = new Set<string>();
  const guards = new Set<string>();
  for (const [, state] of stateEntries(definition)) {
    for (const event of Object.values(isRecord(state.events) ? state.events : {})) {
      if (!isRecord(event)) continue;
      if (isRecord(event.guard) && typeof event.guard.name === 'string')
        guards.add(event.guard.name);
      for (const name of commandNames(event.commands)) commands.add(name);
    }
    for (const name of commandNames(isRecord(state.onEnter) ? state.onEnter.commands : undefined))
      commands.add(name);
  }
  return { commands: [...commands], guards: [...guards] };
}

/** Non-terminal instances stamped with the stored version. */
export function countActiveInstances(
  instanceStore: WorkflowInstanceStore,
  stored: StoredWorkflowDefinition,
): Promise<number> {
  return instanceStore.countInstances({
    workflowName: stored.workflowName,
    definitionVersion: stored.version,
    excludeStates: terminalStates(stored.definitionJson),
  });
}

/**
 * Instances that still require the stored version: non-terminal instances stamped with it and,
 * when the execution store supports `countInstancesUsingDefinition`, instances owning a
 * pending/running/parked durable execution captured under it. Without that capability, stamped
 * instances only. Shared by the startup check and `listDefinitionVersions`, so both agree.
 */
export function countInstancesUsingVersion(
  stores: { instanceStore: WorkflowInstanceStore; executionStore?: WorkflowExecutionStore },
  stored: StoredWorkflowDefinition,
): Promise<number> {
  if (stores.executionStore?.countInstancesUsingDefinition) {
    return stores.executionStore.countInstancesUsingDefinition({
      workflowName: stored.workflowName,
      definitionVersion: stored.version,
      excludeStates: terminalStates(stored.definitionJson),
    });
  }
  return countActiveInstances(stores.instanceStore, stored);
}

/** "1 active instance", "12 active instances". */
export function activeInstancesLabel(count: number): string {
  return `${count} active instance${count === 1 ? '' : 's'}`;
}

function unfinishedExecutionsLabel(count: number): string {
  return `${count} unfinished durable execution${count === 1 ? '' : 's'}`;
}

export interface UnresolvableVersion {
  workflowName: string;
  /**
   * e.g. `Workflow "order": version 3 (12 active instances) references unregistered commands [a], guards [b]`,
   * or `... (1 active instance) is invalid: <validation errors>`, or
   * `... (1 unfinished durable execution) references unregistered commands [a]`.
   */
  description: string;
  /** Only unfinished durable executions require the version (a `versionPolicy: "latest"` workflow). */
  unfinishedExecutionsOnly: boolean;
}

/**
 * Stored versions that something still requires but that cannot execute: they
 * reference a command or guard that is not registered, or their snapshot is
 * structurally invalid (validated as `DefinitionResolver` does, structure only).
 *
 * For a pinned workflow, a version is required by its active instances, counted
 * with {@link countInstancesUsingVersion}. Instances of a `versionPolicy: "latest"`
 * workflow always run the registered definition, but a durable execution runs the
 * definition it captured at enqueue, so there a version is required only by
 * unfinished executions, and only its commands are checked: recovery never
 * evaluates a guard. That needs the execution store's optional
 * `countUnfinishedExecutionsUsingDefinition`; without it, "latest" workflows are
 * skipped. Without a guard registry, every guard reference is missing.
 */
export async function findUnresolvableVersions(deps: {
  definitionRegistry: WorkflowDefinitionRegistry;
  definitionStore: WorkflowDefinitionStore;
  instanceStore: WorkflowInstanceStore;
  executionStore?: WorkflowExecutionStore;
  commandRegistry: WorkflowCommandRegistry;
  guardRegistry?: WorkflowGuardRegistry;
}): Promise<UnresolvableVersion[]> {
  const validator = new WorkflowValidator();
  const problems: UnresolvableVersion[] = [];
  const countUnfinished = deps.executionStore?.countUnfinishedExecutionsUsingDefinition?.bind(
    deps.executionStore,
  );
  for (const registered of deps.definitionRegistry.getAll()) {
    const latest = registered.versionPolicy === 'latest';
    if (latest && !countUnfinished) continue;
    for (const stored of await deps.definitionStore.listVersions(registered.name)) {
      // Validate first: a stored row is untrusted JSON, and the validator turns
      // any malformation into errors that take the fail/warn path below.
      const validation = validator.validate(stored.definitionJson);
      const users = latest
        ? await countUnfinished!({
            workflowName: stored.workflowName,
            definitionVersion: stored.version,
          })
        : await countInstancesUsingVersion(deps, stored);
      if (users === 0) continue;
      const refs = referencedNames(stored.definitionJson);
      const commands = refs.commands.filter((name) => !deps.commandRegistry.has(name));
      const guards = latest ? [] : refs.guards.filter((name) => !deps.guardRegistry?.has(name));
      const reasons: string[] = [];
      if (commands.length > 0 || guards.length > 0) {
        const missing = [
          ...(commands.length > 0 ? [`commands [${commands.join(', ')}]`] : []),
          ...(guards.length > 0 ? [`guards [${guards.join(', ')}]`] : []),
        ].join(', ');
        reasons.push(`references unregistered ${missing}`);
      }
      if (!validation.valid) {
        reasons.push(`is invalid: ${validation.errors.map((e) => e.message).join('; ')}`);
      }
      if (reasons.length === 0) continue;
      const label = latest ? unfinishedExecutionsLabel(users) : activeInstancesLabel(users);
      problems.push({
        workflowName: registered.name,
        description:
          `Workflow "${registered.name}": version ${stored.version} (${label}) ` +
          reasons.join(' and '),
        unfinishedExecutionsOnly: latest,
      });
    }
  }
  return problems;
}
