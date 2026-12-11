import { describe, it, expect } from 'vitest';
import { computeDefinitionHash } from '../../src/util/definition-hash.js';
import type { WorkflowDefinition } from '../../src/types/definition.js';

const baseDefinition: WorkflowDefinition = {
  name: 'order',
  initialState: 'new',
  states: {
    new: {
      events: {
        Submit: { targetState: 'submitted', commands: [{ name: 'createOrder' }] },
      },
    },
    submitted: {},
  },
};

// Hashes computed before definitions were hashed in their JSON form; they must never change.
const PINNED_BASE_HASH = 'sha256:46e00c9fea5c5f1ecd0ca01a1b7657e8ffe06a44fdce2313be418a098cb862ee';
const PINNED_PROTO_HASH = 'sha256:b143f79e242f02f87e5dc67e915a3bd5ead233ae0bdd295293a1281d19d36143';

describe('computeDefinitionHash', () => {
  it('returns a sha256-prefixed hex digest', () => {
    expect(computeDefinitionHash(baseDefinition)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('is deterministic for the same definition', () => {
    expect(computeDefinitionHash(baseDefinition)).toBe(computeDefinitionHash(baseDefinition));
  });

  it('is insensitive to object key order at every nesting level', () => {
    const reordered: WorkflowDefinition = {
      states: {
        submitted: {},
        new: {
          events: {
            Submit: { commands: [{ name: 'createOrder' }], targetState: 'submitted' },
          },
        },
      },
      initialState: 'new',
      name: 'order',
    };
    expect(computeDefinitionHash(reordered)).toBe(computeDefinitionHash(baseDefinition));
  });

  it('excludes the version field from the hash', () => {
    const versioned = { ...baseDefinition, version: 7 };
    expect(computeDefinitionHash(versioned)).toBe(computeDefinitionHash(baseDefinition));
  });

  it('excludes the (future) versionPolicy field from the hash', () => {
    const withPolicy = { ...baseDefinition, versionPolicy: 'latest' } as WorkflowDefinition;
    expect(computeDefinitionHash(withPolicy)).toBe(computeDefinitionHash(baseDefinition));
  });

  it('changes when content changes', () => {
    const changed: WorkflowDefinition = structuredClone(baseDefinition);
    changed.states.submitted = { context: { flag: true } };
    expect(computeDefinitionHash(changed)).not.toBe(computeDefinitionHash(baseDefinition));
  });

  it('treats an explicitly-undefined property the same as an absent one', () => {
    const withUndefined = { ...baseDefinition, version: undefined } as WorkflowDefinition;
    expect(computeDefinitionHash(withUndefined)).toBe(computeDefinitionHash(baseDefinition));
  });

  it('preserves array order (command order is semantic)', () => {
    const twoCommands: WorkflowDefinition = structuredClone(baseDefinition);
    twoCommands.states.new.events!.Submit.commands = [{ name: 'a' }, { name: 'b' }];
    const swapped: WorkflowDefinition = structuredClone(baseDefinition);
    swapped.states.new.events!.Submit.commands = [{ name: 'b' }, { name: 'a' }];
    expect(computeDefinitionHash(twoCommands)).not.toBe(computeDefinitionHash(swapped));
  });

  it('keeps an own __proto__ key as content', () => {
    // JSON.parse creates "__proto__" as an ordinary own key; it must count like any other.
    const json =
      '{"name":"wf","initialState":"a","states":{"a":{"metadata":{"__proto__":{"owner":"X"}}}}}';
    const a = JSON.parse(json) as WorkflowDefinition;
    const b = JSON.parse(json.replace('"X"', '"Y"')) as WorkflowDefinition;
    expect(computeDefinitionHash(a)).not.toBe(computeDefinitionHash(b));
  });

  it('hashes a Date by its JSON form, as the definition stores persist it', () => {
    // pg and kysely store JSON.stringify(definition): a Date comes back as its ISO string.
    // The hash of the registered copy must match the hash recomputed on the stored copy.
    const withDate: WorkflowDefinition = structuredClone(baseDefinition);
    withDate.states.submitted = {
      metadata: { effectiveFrom: new Date('2026-01-01T00:00:00.000Z') },
    };
    const stored = JSON.parse(JSON.stringify(withDate)) as WorkflowDefinition;
    expect(computeDefinitionHash(withDate)).toBe(computeDefinitionHash(stored));

    const otherDate: WorkflowDefinition = structuredClone(baseDefinition);
    otherDate.states.submitted = {
      metadata: { effectiveFrom: new Date('2027-01-01T00:00:00.000Z') },
    };
    expect(computeDefinitionHash(otherDate)).not.toBe(computeDefinitionHash(withDate));
  });

  it('honours toJSON exactly as JSON.stringify does (key argument, nesting, arrays)', () => {
    const viaToJSON = {
      ...baseDefinition,
      states: {
        ...baseDefinition.states,
        submitted: {
          metadata: {
            custom: { toJSON: (key: string) => ({ from: key, b: 2, a: 1 }) },
            list: [{ toJSON: () => 'item' }],
          },
        },
      },
    } as WorkflowDefinition;
    const plain: WorkflowDefinition = {
      ...baseDefinition,
      states: {
        ...baseDefinition.states,
        submitted: { metadata: { list: ['item'], custom: { a: 1, b: 2, from: 'custom' } } },
      },
    };
    expect(computeDefinitionHash(viaToJSON)).toBe(computeDefinitionHash(plain));
  });

  it('hashes an ordinary definition exactly as before (no forced version bumps)', () => {
    const definition: WorkflowDefinition = {
      name: 'order',
      version: 3,
      versionPolicy: 'latest',
      initialState: 'new',
      states: {
        new: {
          context: { tier: 'silver', tags: ['a', 'b'] },
          events: {
            Submit: {
              targetState: 'done',
              guard: { name: 'g' },
              commands: [{ name: 'c', metadata: { retries: 2 } }],
              timeout: { afterMinutes: 5 },
            },
          },
        },
        done: { onEnter: { commands: [{ name: 'notify' }] }, metadata: { final: true } },
      },
    };
    expect(computeDefinitionHash(definition)).toBe(
      'sha256:707d90bfda1b60e804fa96a897bcfbb3ee9b0cd2fbff1da1399992e51682f935',
    );
  });

  it('pins the hash of the representative base definition and its own __proto__ key', () => {
    // Guards against the JSON-form change shifting the hash of ordinary JSON definitions.
    expect(computeDefinitionHash(baseDefinition)).toBe(PINNED_BASE_HASH);
    const json =
      '{"name":"wf","initialState":"a","states":{"a":{"metadata":{"__proto__":{"owner":"X"}}}}}';
    expect(computeDefinitionHash(JSON.parse(json) as WorkflowDefinition)).toBe(PINNED_PROTO_HASH);
  });
});
