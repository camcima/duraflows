import { describe, it, expect } from 'vitest';
import { WorkflowRuntime } from '../../src/runtime/workflow-runtime.js';
import { InMemoryDefinitionRegistry } from '../../src/registry/definition-registry.js';
import { InMemoryCommandRegistry } from '../../src/registry/command-registry.js';
import { WorkflowValidator } from '../../src/validation/workflow-validator.js';
import { WorkflowCompiler } from '../../src/compilation/workflow-compiler.js';
import { InvalidArgumentError } from '../../src/errors/index.js';
import type {
  WorkflowInstanceStore,
  WorkflowHistoryStore,
  WorkflowIdempotencyStore,
  WorkflowTransactionRunner,
} from '../../src/types/persistence.js';
import type { WorkflowExecutionStore } from '../../src/types/durable.js';

// Validation must reject before any store call — these stubs prove it.
const unreachable = () => {
  throw new Error('store must not be reached when input validation fails');
};
const instanceStore = {
  create: unreachable,
  findByUuid: unreachable,
  lockByUuid: unreachable,
  update: unreachable,
  findExpired: unreachable,
} as unknown as WorkflowInstanceStore;
const historyStore = {
  append: unreachable,
  findByInstanceUuid: unreachable,
} as unknown as WorkflowHistoryStore;
const idempotencyStore = {
  find: unreachable,
  reserve: unreachable,
  complete: unreachable,
} as unknown as WorkflowIdempotencyStore;
const executionStore = new Proxy({}, { get: () => unreachable }) as WorkflowExecutionStore;
const transactionRunner: WorkflowTransactionRunner = {
  runInTransaction: async (callback) => callback(),
};

function baseOptions() {
  const definitionRegistry = new InMemoryDefinitionRegistry({
    validator: new WorkflowValidator(),
    compiler: new WorkflowCompiler(),
  });
  definitionRegistry.register({
    name: 'wf',
    initialState: 'new',
    states: { new: { events: { go: { targetState: 'done' } } }, done: {} },
  });
  return {
    definitionRegistry,
    commandRegistry: new InMemoryCommandRegistry(),
    instanceStore,
    historyStore,
    transactionRunner,
    clock: { now: () => new Date('2026-01-01T00:00:00Z') },
  };
}

describe('WorkflowRuntime input validation (AR-05)', () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'rejects processExpiredWorkflows limit %s',
    async (limit) => {
      const runtime = new WorkflowRuntime(baseOptions());
      await expect(runtime.processExpiredWorkflows({ limit })).rejects.toBeInstanceOf(
        InvalidArgumentError,
      );
    },
  );

  it.each([0, -1, 1.5, Number.NaN])('rejects getHistory limit %s', async (limit) => {
    const runtime = new WorkflowRuntime(baseOptions());
    await expect(runtime.getHistory('some-uuid', { limit })).rejects.toBeInstanceOf(
      InvalidArgumentError,
    );
  });

  it.each([-1, 1.5, Number.NaN])('rejects getHistory offset %s', async (offset) => {
    const runtime = new WorkflowRuntime(baseOptions());
    await expect(runtime.getHistory('some-uuid', { offset })).rejects.toBeInstanceOf(
      InvalidArgumentError,
    );
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects maxOnEnterDepth %s at construction',
    (maxOnEnterDepth) => {
      expect(() => new WorkflowRuntime({ ...baseOptions(), maxOnEnterDepth })).toThrow(
        InvalidArgumentError,
      );
    },
  );

  it('accepts valid values', () => {
    expect(() => new WorkflowRuntime({ ...baseOptions(), maxOnEnterDepth: 5 })).not.toThrow();
  });
});

// PostgreSQL rejects NUL in text (22021) and jsonb (22P05), and a lone surrogate in jsonb (22P02).
// Such input must fail before any store call, so no command can run ahead of a doomed write.
describe('WorkflowRuntime rejects input PostgreSQL cannot store', () => {
  const STORE = 'store must not be reached when input validation fails';
  const NUL = 'x\u0000secret';
  const LONE_HIGH = 'x\ud800secret';
  const LONE_LOW = 'secret\udc00x';

  const unstorableJson: Array<[string, Record<string, unknown>]> = [
    ['a NUL in a string value', { note: NUL }],
    ['a lone high surrogate in a string value', { note: LONE_HIGH }],
    ['a lone low surrogate in a string value', { note: LONE_LOW }],
    ['a NUL in a key', { [NUL]: 1 }],
    ['a lone surrogate in a key', { [LONE_HIGH]: 1 }],
    ['a NUL nested in an array', { deep: { list: [1, { note: NUL }] } }],
    ['a NUL produced by toJSON', { at: { toJSON: () => NUL } }],
  ];

  async function expectRejected(promise: Promise<unknown>, field: string) {
    const error: unknown = await promise.then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(InvalidArgumentError);
    const message = (error as Error).message;
    expect(message).toContain(field);
    expect(message).not.toContain('secret');
  }

  describe('triggerEvent', () => {
    it.each(unstorableJson)('rejects triggerMetadata with %s', async (_label, triggerMetadata) => {
      const runtime = new WorkflowRuntime({ ...baseOptions(), idempotencyStore });
      await expectRejected(
        runtime.triggerEvent({ workflowInstanceUuid: 'u', eventName: 'go', triggerMetadata }),
        'triggerMetadata',
      );
      await expectRejected(
        runtime.triggerEvent({
          workflowInstanceUuid: 'u',
          eventName: 'go',
          idempotencyKey: 'k',
          triggerMetadata,
        }),
        'triggerMetadata',
      );
    });

    it.each([
      [
        'a cycle',
        (() => {
          const cyclic: Record<string, unknown> = {};
          cyclic.self = cyclic;
          return cyclic;
        })(),
      ],
      ['a BigInt', { n: 1n }],
    ])('rejects triggerMetadata that cannot be serialized: %s', async (_label, triggerMetadata) => {
      const runtime = new WorkflowRuntime(baseOptions());
      await expectRejected(
        runtime.triggerEvent({ workflowInstanceUuid: 'u', eventName: 'go', triggerMetadata }),
        'triggerMetadata',
      );
    });

    it.each([false, true])('rejects a NUL in eventName (idempotency key: %s)', async (keyed) => {
      const runtime = new WorkflowRuntime({ ...baseOptions(), idempotencyStore });
      await expectRejected(
        runtime.triggerEvent({
          workflowInstanceUuid: 'u',
          eventName: 'go\u0000secret',
          ...(keyed ? { idempotencyKey: 'k' } : {}),
        }),
        'eventName',
      );
    });

    it('accepts surrogate pairs, Dates and undefined members', async () => {
      const runtime = new WorkflowRuntime(baseOptions());
      await expect(
        runtime.triggerEvent({
          workflowInstanceUuid: 'u',
          eventName: 'go \u{1F600}',
          triggerMetadata: {
            '\u{1F600}': '\u{1F600}',
            at: new Date(),
            gone: undefined,
            fn: () => 1,
          },
        }),
      ).rejects.toThrow(STORE);
    });
  });

  describe('createInstance', () => {
    it.each(['context', 'metadata', 'triggerMetadata'] as const)(
      'rejects unstorable %s',
      async (field) => {
        const runtime = new WorkflowRuntime(baseOptions());
        for (const [, value] of unstorableJson) {
          await expectRejected(
            runtime.createInstance({ workflowName: 'wf', [field]: value }),
            field,
          );
        }
      },
    );

    it('accepts storable input', async () => {
      const runtime = new WorkflowRuntime(baseOptions());
      await expect(
        runtime.createInstance({
          workflowName: 'wf',
          context: { emoji: '\u{1F600}' },
          metadata: { at: new Date() },
          triggerMetadata: { ok: true },
        }),
      ).rejects.toThrow(STORE);
    });
  });

  describe('enqueueEvent', () => {
    it.each(unstorableJson.filter(([label]) => !label.includes('toJSON')))(
      'rejects subject and triggerMetadata with %s',
      async (_label, value) => {
        const runtime = new WorkflowRuntime({ ...baseOptions(), executionStore });
        const input = { workflowInstanceUuid: 'u', eventName: 'go', idempotencyKey: 'k' };
        await expectRejected(runtime.enqueueEvent({ ...input, subject: value }), 'subject');
        await expectRejected(
          runtime.enqueueEvent({ ...input, triggerMetadata: value }),
          'triggerMetadata',
        );
      },
    );
  });
});
