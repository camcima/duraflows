import { describe, it, expect, vi } from 'vitest';
import {
  activeInstancesLabel,
  countInstancesUsingVersion,
  findUnresolvableVersions,
  terminalStates,
  referencedNames,
} from '../../src/runtime/definition-executability.js';
import type { WorkflowDefinition } from '../../src/types/definition.js';
import type { WorkflowInstanceStore } from '../../src/types/persistence.js';
import type { WorkflowExecutionStore } from '../../src/types/durable.js';
import {
  InMemoryCommandRegistry,
  InMemoryDefinitionRegistry,
  computeDefinitionHash,
} from '../../src/index.js';
import { InMemoryDefinitionStore } from '../helpers/in-memory-persistence.js';

const definition: WorkflowDefinition = {
  name: 'wf',
  initialState: 'a',
  states: {
    a: {
      events: {
        Go: { targetState: 'b', guard: { name: 'g1' }, commands: [{ name: 'c1' }, { name: 'c2' }] },
      },
    },
    b: { onEnter: { targetState: 'c', commands: [{ name: 'c3' }, { name: 'c1' }] } },
    c: {},
    d: { events: {} },
  },
};

describe('terminalStates', () => {
  it('returns every state with no events, whether or not it has an onEnter', () => {
    // onEnter runs only on entry, within the transition, so an instance resting in an
    // event-less state never executes this version again.
    expect(terminalStates(definition)).toEqual(['b', 'c', 'd']);
  });
});

describe('referencedNames', () => {
  it('collects each command and guard once, in definition order', () => {
    expect(referencedNames(definition)).toEqual({ commands: ['c1', 'c2', 'c3'], guards: ['g1'] });
  });
});

describe('countInstancesUsingVersion', () => {
  const stored = {
    workflowName: 'wf',
    version: 2,
    contentHash: 'h',
    definitionJson: definition,
    registeredAt: new Date(),
  };

  it('counts stamped instances and unfinished executions through the execution store when it can', async () => {
    const instanceStore = {
      countInstances: vi.fn(async () => 1),
    } as unknown as WorkflowInstanceStore;
    const countInstancesUsingDefinition = vi.fn(async () => 3);
    const executionStore = { countInstancesUsingDefinition } as unknown as WorkflowExecutionStore;
    expect(await countInstancesUsingVersion({ instanceStore, executionStore }, stored)).toBe(3);
    expect(countInstancesUsingDefinition).toHaveBeenCalledWith({
      workflowName: 'wf',
      definitionVersion: 2,
      excludeStates: ['b', 'c', 'd'],
    });
    expect(instanceStore.countInstances).not.toHaveBeenCalled();
  });

  it('counts only stamped instances without an execution store or its usage query', async () => {
    const countInstances = vi.fn(async () => 1);
    const instanceStore = { countInstances } as unknown as WorkflowInstanceStore;
    expect(await countInstancesUsingVersion({ instanceStore }, stored)).toBe(1);
    const executionStore = {} as WorkflowExecutionStore;
    expect(await countInstancesUsingVersion({ instanceStore, executionStore }, stored)).toBe(1);
    expect(countInstances).toHaveBeenCalledWith({
      workflowName: 'wf',
      definitionVersion: 2,
      excludeStates: ['b', 'c', 'd'],
    });
  });
});

describe('findUnresolvableVersions with durable executions', () => {
  const v1: WorkflowDefinition = {
    name: 'order',
    initialState: 'new',
    states: {
      new: {
        events: {
          Pay: {
            targetState: 'paid',
            guard: { name: 'isVip' },
            commands: [{ name: 'legacyCharge' }],
          },
        },
      },
      paid: {},
    },
  };
  const v2: WorkflowDefinition = {
    name: 'order',
    version: 2,
    initialState: 'new',
    states: {
      new: { events: { Pay: { targetState: 'paid', commands: [{ name: 'charge' }] } } },
      paid: {},
    },
  };

  async function check(
    policy: 'pinned' | 'latest',
    executionStore?: Partial<WorkflowExecutionStore>,
  ) {
    const definitionStore = new InMemoryDefinitionStore();
    for (const d of [v1, v2])
      await definitionStore.ensure({
        workflowName: d.name,
        version: d.version ?? 1,
        contentHash: computeDefinitionHash(d),
        definitionJson: d,
      });
    const definitionRegistry = new InMemoryDefinitionRegistry();
    definitionRegistry.register({ ...v2, versionPolicy: policy });
    const commandRegistry = new InMemoryCommandRegistry();
    commandRegistry.register('charge', { execute: async () => ({ ok: true }) });
    // No stamped instance requires either version.
    const instanceStore = {
      countInstances: vi.fn(async () => 0),
    } as unknown as WorkflowInstanceStore;
    return findUnresolvableVersions({
      definitionRegistry,
      definitionStore,
      instanceStore,
      executionStore: executionStore as WorkflowExecutionStore | undefined,
      commandRegistry,
    });
  }

  it('reports a pinned version that only an unfinished execution still requires', async () => {
    const countInstancesUsingDefinition = vi.fn(async (o: { definitionVersion: number }) =>
      o.definitionVersion === 1 ? 1 : 0,
    );
    expect(await check('pinned', { countInstancesUsingDefinition })).toEqual([
      {
        workflowName: 'order',
        description:
          'Workflow "order": version 1 (1 active instance) references unregistered commands [legacyCharge], guards [isVip]',
        unfinishedExecutionsOnly: false,
      },
    ]);
  });

  it('checks the commands of versions unfinished executions captured under versionPolicy "latest"', async () => {
    const countUnfinishedExecutionsUsingDefinition = vi.fn(
      async (o: { definitionVersion: number }) => (o.definitionVersion === 1 ? 2 : 0),
    );
    // Recovery never evaluates a guard (it ran once, at enqueue), so only commands are required.
    expect(await check('latest', { countUnfinishedExecutionsUsingDefinition })).toEqual([
      {
        workflowName: 'order',
        description:
          'Workflow "order": version 1 (2 unfinished durable executions) references unregistered commands [legacyCharge]',
        unfinishedExecutionsOnly: true,
      },
    ]);
    expect(countUnfinishedExecutionsUsingDefinition).toHaveBeenCalledWith({
      workflowName: 'order',
      definitionVersion: 1,
    });
  });

  it('skips a "latest" workflow without an execution store or its unfinished-execution query', async () => {
    expect(await check('latest')).toEqual([]);
    expect(await check('latest', { countInstancesUsingDefinition: vi.fn(async () => 1) })).toEqual(
      [],
    );
  });
});

describe('on malformed stored definitions', () => {
  const malformed = (json: unknown) => json as WorkflowDefinition;

  it('terminalStates returns no states when states is missing or not an object', () => {
    expect(terminalStates(malformed({ name: 'wf', initialState: 'a' }))).toEqual([]);
    expect(terminalStates(malformed({ name: 'wf', initialState: 'a', states: null }))).toEqual([]);
    expect(terminalStates(malformed({ name: 'wf', initialState: 'a', states: [{}] }))).toEqual([]);
  });

  it('terminalStates never treats a malformed state as terminal', () => {
    const json = malformed({
      name: 'wf',
      initialState: 'a',
      states: { a: null, b: 5, c: {}, d: { events: null } },
    });
    expect(terminalStates(json)).toEqual(['c', 'd']);
  });

  it('referencedNames skips malformed states, events, command lists and references', () => {
    const json = malformed({
      name: 'wf',
      initialState: 'a',
      states: {
        a: null,
        b: {
          events: {
            x: null,
            y: { commands: { name: 'c0' }, guard: null },
            z: { commands: [null, { name: 'c1' }] },
          },
        },
        c: { events: 5, onEnter: { commands: 'c2' } },
        d: { onEnter: null, events: { w: { guard: { name: 'g1' }, commands: [{ name: 7 }] } } },
      },
    });
    expect(referencedNames(json)).toEqual({ commands: ['c1'], guards: ['g1'] });
    expect(referencedNames(malformed({ name: 'wf', initialState: 'a' }))).toEqual({
      commands: [],
      guards: [],
    });
  });
});

describe('activeInstancesLabel', () => {
  it('pluralizes the instance count', () => {
    expect(activeInstancesLabel(1)).toBe('1 active instance');
    expect(activeInstancesLabel(0)).toBe('0 active instances');
    expect(activeInstancesLabel(12)).toBe('12 active instances');
  });
});
