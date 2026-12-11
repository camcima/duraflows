import 'reflect-metadata';
import { describe, it, expect } from 'vitest';
import { Test } from '@nestjs/testing';
import { Injectable, Scope } from '@nestjs/common';
import {
  WorkflowModule,
  WorkflowCommand,
  WorkflowService,
  WORKFLOW_COMMAND_REGISTRY,
  WORKFLOW_DEFINITION_REGISTRY,
} from '@duraflows/nestjs';
import {
  WorkflowError,
  WorkflowDefinitionError,
  type WorkflowCommand as WorkflowCommandInterface,
  type CommandResult,
  type WorkflowExecutionContext,
  type WorkflowDefinition,
  type WorkflowPersistenceProvider,
  type WorkflowClock,
  type WorkflowInstanceStore,
  type WorkflowHistoryStore,
  type WorkflowHistoryRecord,
  type WorkflowTransactionRunner,
  type WorkflowInstance,
  type WorkflowCommandRegistry,
  type WorkflowDefinitionRegistry as DefinitionRegistryType,
} from '@duraflows/core';
import { createInMemoryPersistence } from '../../../duraflows-core/tests/helpers/in-memory-persistence.js';

// ---------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------

const stubInstanceStore: WorkflowInstanceStore = {
  async create(_instance: WorkflowInstance): Promise<void> {},
  async findByUuid(_uuid: string): Promise<WorkflowInstance | null> {
    return null;
  },
  async lockByUuid(_uuid: string): Promise<WorkflowInstance | null> {
    return null;
  },
  async update(_instance: WorkflowInstance): Promise<void> {},
  async findExpired(_limit: number, _now: Date): Promise<WorkflowInstance[]> {
    return [];
  },
  async findParkedTimeouts(): Promise<WorkflowInstance[]> {
    return [];
  },
  async countInstances(): Promise<number> {
    return 0;
  },
};

const stubHistoryStore: WorkflowHistoryStore = {
  async append(_entry: WorkflowHistoryRecord): Promise<string> {
    return 'history-uuid';
  },
  async findByInstanceUuid(
    _uuid: string,
    _options?: { limit?: number; offset?: number },
  ): Promise<WorkflowHistoryRecord[]> {
    return [];
  },
};

const stubTransactionRunner: WorkflowTransactionRunner = {
  async runInTransaction<T>(callback: () => Promise<T>): Promise<T> {
    return callback();
  },
};

const fixedClock: WorkflowClock = { now: () => new Date('2026-01-15T12:00:00.000Z') };

const stubPersistence: WorkflowPersistenceProvider = {
  instanceStore: stubInstanceStore,
  historyStore: stubHistoryStore,
  transactionRunner: stubTransactionRunner,
};

// ---------------------------------------------------------------------------
// Decorated command classes
// ---------------------------------------------------------------------------

@WorkflowCommand('decorated-approve')
class DecoratedApproveCommand implements WorkflowCommandInterface {
  async execute(_subject: unknown, _context: WorkflowExecutionContext): Promise<CommandResult> {
    return { ok: true, code: 'APPROVED' };
  }
}

@WorkflowCommand('decorated-reject')
class DecoratedRejectCommand implements WorkflowCommandInterface {
  async execute(_subject: unknown, _context: WorkflowExecutionContext): Promise<CommandResult> {
    return { ok: true, code: 'REJECTED' };
  }
}

// Explicit (non-decorated) command
@Injectable()
class ExplicitShipCommand implements WorkflowCommandInterface {
  async execute(_subject: unknown, _context: WorkflowExecutionContext): Promise<CommandResult> {
    return { ok: true, code: 'SHIPPED' };
  }
}

// ---------------------------------------------------------------------------
// Workflow definitions
// ---------------------------------------------------------------------------

const workflowWithDecoratedCommands: WorkflowDefinition = {
  name: 'decorated-wf',
  initialState: 'pending',
  states: {
    pending: {
      events: {
        approve: {
          targetState: 'approved',
          commands: [{ name: 'decorated-approve' }],
        },
      },
    },
    approved: {},
  },
};

const workflowWithMixedCommands: WorkflowDefinition = {
  name: 'mixed-wf',
  initialState: 'pending',
  states: {
    pending: {
      events: {
        approve: {
          targetState: 'approved',
          commands: [{ name: 'decorated-approve' }],
        },
        ship: {
          targetState: 'shipped',
          commands: [{ name: 'explicit-ship' }],
        },
      },
    },
    approved: {},
    shipped: {},
  },
};

const workflowWithUnknownCommand: WorkflowDefinition = {
  name: 'unknown-cmd-wf',
  initialState: 'pending',
  states: {
    pending: {
      events: {
        doSomething: {
          targetState: 'done',
          commands: [{ name: 'nonexistent-command' }],
        },
      },
    },
    done: {},
  },
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('@WorkflowCommand decorator auto-discovery', () => {
  it('discovers decorated commands without explicit commands array', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        WorkflowModule.forRoot({
          workflows: [workflowWithDecoratedCommands],
          persistence: stubPersistence,
          clock: fixedClock,
        }),
      ],
      providers: [DecoratedApproveCommand],
    }).compile();

    const registry = moduleRef.get<WorkflowCommandRegistry>(WORKFLOW_COMMAND_REGISTRY);
    expect(registry.has('decorated-approve')).toBe(true);

    const command = registry.get('decorated-approve');
    expect(command).toBeInstanceOf(DecoratedApproveCommand);
  });

  it('decorator applies @Injectable automatically — no need for both decorators', async () => {
    // DecoratedApproveCommand only has @WorkflowCommand, not @Injectable
    // It should still be resolvable via NestJS DI
    const moduleRef = await Test.createTestingModule({
      imports: [
        WorkflowModule.forRoot({
          workflows: [workflowWithDecoratedCommands],
          persistence: stubPersistence,
          clock: fixedClock,
        }),
      ],
      providers: [DecoratedApproveCommand],
    }).compile();

    const command = moduleRef.get(DecoratedApproveCommand);
    expect(command).toBeInstanceOf(DecoratedApproveCommand);
  });

  it('supports mixed mode — some explicit, some decorated', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        WorkflowModule.forRoot({
          workflows: [workflowWithMixedCommands],
          commands: [{ name: 'explicit-ship', useClass: ExplicitShipCommand }],
          persistence: stubPersistence,
          clock: fixedClock,
        }),
      ],
      providers: [DecoratedApproveCommand],
    }).compile();

    const registry = moduleRef.get<WorkflowCommandRegistry>(WORKFLOW_COMMAND_REGISTRY);

    // Decorated command
    expect(registry.has('decorated-approve')).toBe(true);
    expect(registry.get('decorated-approve')).toBeInstanceOf(DecoratedApproveCommand);

    // Explicit command
    expect(registry.has('explicit-ship')).toBe(true);
    expect(registry.get('explicit-ship')).toBeInstanceOf(ExplicitShipCommand);
  });

  it('throws on name conflict between explicit and decorated', async () => {
    // Register "decorated-approve" both ways
    await expect(
      Test.createTestingModule({
        imports: [
          WorkflowModule.forRoot({
            workflows: [],
            commands: [{ name: 'decorated-approve', useClass: ExplicitShipCommand }],
            persistence: stubPersistence,
            clock: fixedClock,
          }),
        ],
        providers: [DecoratedApproveCommand],
      }).compile(),
    ).rejects.toThrow(WorkflowError);
  });

  it('backwards compatibility — explicit commands array still works without decorators', async () => {
    const simpleWorkflow: WorkflowDefinition = {
      name: 'explicit-wf',
      initialState: 'pending',
      states: {
        pending: {
          events: {
            ship: {
              targetState: 'shipped',
              commands: [{ name: 'explicit-ship' }],
            },
          },
        },
        shipped: {},
      },
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        WorkflowModule.forRoot({
          workflows: [simpleWorkflow],
          commands: [{ name: 'explicit-ship', useClass: ExplicitShipCommand }],
          persistence: stubPersistence,
          clock: fixedClock,
        }),
      ],
    }).compile();

    const registry = moduleRef.get<WorkflowCommandRegistry>(WORKFLOW_COMMAND_REGISTRY);
    expect(registry.has('explicit-ship')).toBe(true);
    expect(registry.get('explicit-ship')).toBeInstanceOf(ExplicitShipCommand);
  });

  it('works with forRootAsync', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        WorkflowModule.forRootAsync({
          useFactory: () => ({
            workflows: [workflowWithDecoratedCommands],
            persistence: stubPersistence,
            clock: fixedClock,
          }),
        }),
      ],
      providers: [DecoratedApproveCommand],
    }).compile();

    const registry = moduleRef.get<WorkflowCommandRegistry>(WORKFLOW_COMMAND_REGISTRY);
    expect(registry.has('decorated-approve')).toBe(true);
    expect(registry.get('decorated-approve')).toBeInstanceOf(DecoratedApproveCommand);
  });

  it('discovers multiple decorated commands', async () => {
    const workflow: WorkflowDefinition = {
      name: 'multi-decorated-wf',
      initialState: 'pending',
      states: {
        pending: {
          events: {
            approve: {
              targetState: 'approved',
              commands: [{ name: 'decorated-approve' }],
            },
            reject: {
              targetState: 'rejected',
              commands: [{ name: 'decorated-reject' }],
            },
          },
        },
        approved: {},
        rejected: {},
      },
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        WorkflowModule.forRoot({
          workflows: [workflow],
          persistence: stubPersistence,
          clock: fixedClock,
        }),
      ],
      providers: [DecoratedApproveCommand, DecoratedRejectCommand],
    }).compile();

    const registry = moduleRef.get<WorkflowCommandRegistry>(WORKFLOW_COMMAND_REGISTRY);
    expect(registry.has('decorated-approve')).toBe(true);
    expect(registry.has('decorated-reject')).toBe(true);
  });

  it('startup validation catches unknown command names in workflow definitions', async () => {
    await expect(
      Test.createTestingModule({
        imports: [
          WorkflowModule.forRoot({
            workflows: [workflowWithUnknownCommand],
            persistence: stubPersistence,
            clock: fixedClock,
          }),
        ],
      }).compile(),
    ).rejects.toThrow(WorkflowDefinitionError);
  });

  it('startup validation passes when all commands are registered', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        WorkflowModule.forRoot({
          workflows: [workflowWithDecoratedCommands],
          persistence: stubPersistence,
          clock: fixedClock,
        }),
      ],
      providers: [DecoratedApproveCommand],
    }).compile();

    const registry = moduleRef.get<DefinitionRegistryType>(WORKFLOW_DEFINITION_REGISTRY);
    expect(registry.has('decorated-wf')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Combining @WorkflowCommand with an explicit @Injectable({ scope })
// ---------------------------------------------------------------------------

// Class decorators run bottom-up: here `@Injectable` runs first and
// `@WorkflowCommand` second.
@WorkflowCommand('scoped-above')
@Injectable({ scope: Scope.TRANSIENT })
class CommandAboveInjectable implements WorkflowCommandInterface {
  async execute(_subject: unknown, _context: WorkflowExecutionContext): Promise<CommandResult> {
    return { ok: true };
  }
}

@Injectable({ scope: Scope.TRANSIENT })
@WorkflowCommand('scoped-below')
class CommandBelowInjectable implements WorkflowCommandInterface {
  async execute(_subject: unknown, _context: WorkflowExecutionContext): Promise<CommandResult> {
    return { ok: true };
  }
}

describe('@WorkflowCommand combined with @Injectable({ scope })', () => {
  it.each([
    ['@WorkflowCommand above @Injectable', 'scoped-above', CommandAboveInjectable],
    ['@WorkflowCommand below @Injectable', 'scoped-below', CommandBelowInjectable],
  ] as const)(
    'keeps the TRANSIENT scope so the registry rejects the command (%s)',
    async (_label, name, cls) => {
      const moduleRef = await Test.createTestingModule({
        imports: [
          WorkflowModule.forRoot({
            workflows: [],
            persistence: stubPersistence,
            clock: fixedClock,
          }),
        ],
        providers: [cls],
      }).compile();

      const registry = moduleRef.get<WorkflowCommandRegistry>(WORKFLOW_COMMAND_REGISTRY);
      expect(registry.has(name)).toBe(true);
      // Scoped commands are unsupported: the loud singleton-scope error, never a
      // silently shared instance.
      expect(() => registry.get(name)).toThrow(WorkflowError);
      expect(() => registry.get(name)).toThrow(/must be singleton-scoped/);
    },
  );

  it('still resolves a plain @WorkflowCommand class as a singleton', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        WorkflowModule.forRoot({
          workflows: [workflowWithDecoratedCommands],
          persistence: stubPersistence,
          clock: fixedClock,
        }),
      ],
      providers: [DecoratedApproveCommand],
    }).compile();

    const registry = moduleRef.get<WorkflowCommandRegistry>(WORKFLOW_COMMAND_REGISTRY);
    const first = registry.get('decorated-approve');
    expect(first).toBeInstanceOf(DecoratedApproveCommand);
    expect(registry.get('decorated-approve')).toBe(first);
    expect(moduleRef.get(DecoratedApproveCommand)).toBe(first);
  });
});

// ---------------------------------------------------------------------------
// Provider shapes other than the plain class form
// ---------------------------------------------------------------------------

@WorkflowCommand('token-ship')
class TokenShipCommand implements WorkflowCommandInterface {
  static executions = 0;
  async execute(_subject: unknown, _context: WorkflowExecutionContext): Promise<CommandResult> {
    TokenShipCommand.executions++;
    return { ok: true, code: 'SHIPPED' };
  }
}

const tokenShipWorkflow: WorkflowDefinition = {
  name: 'token-ship-wf',
  initialState: 'pending',
  states: {
    pending: {
      events: {
        ship: { targetState: 'shipped', commands: [{ name: 'token-ship' }] },
      },
    },
    shipped: {},
  },
};

async function runShipTransition(service: WorkflowService) {
  const instance = await service.createInstance({ workflowName: 'token-ship-wf' });
  return service.triggerEvent({ workflowInstanceUuid: instance.uuid, eventName: 'ship' });
}

describe('@WorkflowCommand discovery across provider shapes', () => {
  it.each(['forRoot', 'forRootAsync'] as const)(
    'resolves a custom-token useClass provider when a transition runs the command (%s)',
    async (mode) => {
      const persistence = createInMemoryPersistence();
      const workflowModule =
        mode === 'forRoot'
          ? WorkflowModule.forRoot({
              workflows: [tokenShipWorkflow],
              persistence,
              clock: fixedClock,
            })
          : WorkflowModule.forRootAsync({
              useFactory: () => ({
                workflows: [tokenShipWorkflow],
                persistence,
                clock: fixedClock,
              }),
            });
      const moduleRef = await Test.createTestingModule({
        imports: [workflowModule],
        providers: [{ provide: 'SHIP_CMD', useClass: TokenShipCommand }],
      }).compile();

      // Boot-time validation already accepted "token-ship"; the transition is
      // what used to fail, because the command was looked up by its class.
      const before = TokenShipCommand.executions;
      const result = await runShipTransition(moduleRef.get(WorkflowService));

      expect(result.outcome).toBe('success');
      expect(result.toState).toBe('shipped');
      expect(result.commandResults).toEqual([{ ok: true, code: 'SHIPPED' }]);
      expect(TokenShipCommand.executions).toBe(before + 1);

      const registry = moduleRef.get<WorkflowCommandRegistry>(WORKFLOW_COMMAND_REGISTRY);
      expect(registry.get('token-ship')).toBe(moduleRef.get('SHIP_CMD'));
    },
  );

  it('does not double-register a command exposed through a useExisting alias', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        WorkflowModule.forRoot({
          workflows: [tokenShipWorkflow],
          persistence: createInMemoryPersistence(),
          clock: fixedClock,
        }),
      ],
      providers: [TokenShipCommand, { provide: 'SHIP_ALIAS', useExisting: TokenShipCommand }],
    }).compile();
    await moduleRef.init();

    const registry = moduleRef.get<WorkflowCommandRegistry>(WORKFLOW_COMMAND_REGISTRY);
    expect(registry.get('token-ship')).toBe(moduleRef.get(TokenShipCommand));
    expect(moduleRef.get('SHIP_ALIAS')).toBe(moduleRef.get(TokenShipCommand));

    const result = await runShipTransition(moduleRef.get(WorkflowService));
    expect(result.outcome).toBe('success');
  });

  it('still rejects two distinct providers that claim the same command name', async () => {
    // A class provider plus a custom-token useClass of the same class are two
    // separate singletons; picking one silently would be arbitrary.
    await expect(
      Test.createTestingModule({
        imports: [
          WorkflowModule.forRoot({
            workflows: [tokenShipWorkflow],
            persistence: createInMemoryPersistence(),
            clock: fixedClock,
          }),
        ],
        providers: [TokenShipCommand, { provide: 'SHIP_CMD', useClass: TokenShipCommand }],
      }).compile(),
    ).rejects.toThrow(/Command "token-ship" is already registered/);
  });
});
