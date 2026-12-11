import 'reflect-metadata';
import { describe, it, expect, beforeEach } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { Injectable, Module, type OnModuleInit } from '@nestjs/common';
import {
  WorkflowModule,
  WorkflowService,
  WORKFLOW_RUNTIME,
  WORKFLOW_COMMAND_REGISTRY,
  WORKFLOW_DEFINITION_REGISTRY,
  WorkflowInstanceController,
  WorkflowEventController,
  WorkflowQueryController,
  WorkflowTimeoutController,
  type WorkflowModuleAsyncOptions,
} from '@duraflows/nestjs';
import {
  WorkflowRuntime,
  type WorkflowDefinition,
  type WorkflowGuard,
  type WorkflowCommand,
  type CommandResult,
  type WorkflowExecutionContext,
  type WorkflowInstanceStore,
  type WorkflowHistoryStore,
  type WorkflowHistoryRecord,
  type WorkflowTransactionRunner,
  type WorkflowInstance,
  type WorkflowPersistenceProvider,
  type WorkflowClock,
  type WorkflowCommandRegistry,
  type WorkflowDefinitionRegistry,
  type StateEnterEvent,
} from '@duraflows/core';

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

const fixedDate = new Date('2026-01-15T12:00:00.000Z');
const fixedClock: WorkflowClock = { now: () => fixedDate };

const stubPersistence: WorkflowPersistenceProvider = {
  instanceStore: stubInstanceStore,
  historyStore: stubHistoryStore,
  transactionRunner: stubTransactionRunner,
};

// ---------------------------------------------------------------------------
// Test command
// ---------------------------------------------------------------------------

@Injectable()
class TestShipCommand implements WorkflowCommand {
  async execute(_subject: unknown, _context: WorkflowExecutionContext): Promise<CommandResult> {
    return { ok: true, code: 'SHIPPED' };
  }
}

// ---------------------------------------------------------------------------
// Test workflow definition
// ---------------------------------------------------------------------------

const testWorkflow: WorkflowDefinition = {
  name: 'test-shipping',
  initialState: 'waiting',
  states: {
    waiting: {
      events: {
        ship: {
          targetState: 'shipped',
          commands: [{ name: 'test-ship' }],
        },
      },
    },
    shipped: {},
  },
};

// ---------------------------------------------------------------------------
// External config provider (simulates an injected dependency)
// ---------------------------------------------------------------------------

const DB_URL = 'DB_URL';

@Injectable()
class ConfigService {
  getDbUrl(): string {
    return 'postgres://localhost/test';
  }
}

@Module({
  providers: [ConfigService, { provide: DB_URL, useValue: 'postgres://localhost/test' }],
  exports: [ConfigService, DB_URL],
})
class ConfigModule {}

// ---------------------------------------------------------------------------
// Helper: default async options
// ---------------------------------------------------------------------------

function defaultAsyncOptions(
  overrides?: Partial<WorkflowModuleAsyncOptions>,
): WorkflowModuleAsyncOptions {
  return {
    commands: [{ name: 'test-ship', useClass: TestShipCommand }],
    enableControllers: true,
    useFactory: () => ({
      workflows: [testWorkflow],
      persistence: stubPersistence,
      clock: fixedClock,
    }),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('WorkflowModule.forRootAsync()', () => {
  let moduleRef: TestingModule;

  beforeEach(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [WorkflowModule.forRootAsync(defaultAsyncOptions())],
    }).compile();
  });

  it('compiles the module with an async factory', () => {
    expect(moduleRef).toBeDefined();
  });

  it('resolves async factory and makes providers available', async () => {
    const runtime = moduleRef.get(WORKFLOW_RUNTIME);
    expect(runtime).toBeInstanceOf(WorkflowRuntime);
  });

  it('provides an injectable WorkflowService', () => {
    const service = moduleRef.get(WorkflowService);
    expect(service).toBeInstanceOf(WorkflowService);
  });

  it('resolves WORKFLOW_RUNTIME token to a WorkflowRuntime instance', () => {
    const runtime = moduleRef.get(WORKFLOW_RUNTIME);
    expect(runtime).toBeInstanceOf(WorkflowRuntime);
  });

  describe('C1 fix: command classes registered as NestJS providers', () => {
    it('resolves command classes through the module', () => {
      // C1: command useClass entries must be registered as NestJS providers
      // so that ModuleRef.get() can resolve them inside NestCommandRegistry.
      const command = moduleRef.get(TestShipCommand);
      expect(command).toBeInstanceOf(TestShipCommand);
    });

    it('resolves commands through the command registry', () => {
      const registry = moduleRef.get<WorkflowCommandRegistry>(WORKFLOW_COMMAND_REGISTRY);
      expect(registry.has('test-ship')).toBe(true);

      const command = registry.get('test-ship');
      expect(command).toBeInstanceOf(TestShipCommand);
    });
  });

  describe('C2 fix: controllers conditionally registered', () => {
    it('registers controllers when enableControllers is true', async () => {
      const mod = await Test.createTestingModule({
        imports: [WorkflowModule.forRootAsync(defaultAsyncOptions({ enableControllers: true }))],
      }).compile();

      const instanceCtrl = mod.get(WorkflowInstanceController);
      const eventCtrl = mod.get(WorkflowEventController);
      const queryCtrl = mod.get(WorkflowQueryController);
      const timeoutCtrl = mod.get(WorkflowTimeoutController);

      expect(instanceCtrl).toBeInstanceOf(WorkflowInstanceController);
      expect(eventCtrl).toBeInstanceOf(WorkflowEventController);
      expect(queryCtrl).toBeInstanceOf(WorkflowQueryController);
      expect(timeoutCtrl).toBeInstanceOf(WorkflowTimeoutController);
    });

    it('does NOT register controllers when enableControllers is false', async () => {
      const mod = await Test.createTestingModule({
        imports: [WorkflowModule.forRootAsync(defaultAsyncOptions({ enableControllers: false }))],
      }).compile();

      expect(() => mod.get(WorkflowInstanceController)).toThrow();
      expect(() => mod.get(WorkflowEventController)).toThrow();
      expect(() => mod.get(WorkflowQueryController)).toThrow();
      expect(() => mod.get(WorkflowTimeoutController)).toThrow();
    });

    it('does NOT register controllers when enableControllers is omitted (defaults to falsy)', async () => {
      const mod = await Test.createTestingModule({
        imports: [
          WorkflowModule.forRootAsync(defaultAsyncOptions({ enableControllers: undefined })),
        ],
      }).compile();

      expect(() => mod.get(WorkflowInstanceController)).toThrow();
      expect(() => mod.get(WorkflowEventController)).toThrow();
    });
  });

  describe('async factory with injected dependencies', () => {
    it('injects external providers into the factory', async () => {
      let capturedUrl: string | undefined;

      const mod = await Test.createTestingModule({
        imports: [
          WorkflowModule.forRootAsync({
            imports: [ConfigModule],
            commands: [{ name: 'test-ship', useClass: TestShipCommand }],
            enableControllers: false,
            useFactory: (configService: ConfigService) => {
              capturedUrl = configService.getDbUrl();
              return {
                workflows: [testWorkflow],
                persistence: stubPersistence,
                clock: fixedClock,
              };
            },
            inject: [ConfigService],
          }),
        ],
      }).compile();

      expect(capturedUrl).toBe('postgres://localhost/test');
      expect(mod.get(WORKFLOW_RUNTIME)).toBeInstanceOf(WorkflowRuntime);
    });
  });

  it('accepts an empty guards array alongside a custom guardRegistry in forRootAsync', async () => {
    // Regression: previously `guards: []` + custom `guardRegistry` produced
    // an empty knownGuardNames Set that bootstrap validation used to reject
    // every ref the custom registry could resolve.
    const { InMemoryGuardRegistry } = await import('@duraflows/core');
    const customRegistry = new InMemoryGuardRegistry();
    customRegistry.register('isVerified', { name: 'isVerified', evaluate: () => true });

    const guardedDefinition: WorkflowDefinition = {
      name: 'guarded-async-empty-array-wf',
      initialState: 'draft',
      states: {
        draft: {
          events: {
            submit: { guard: { name: 'isVerified' }, targetState: 'submitted' },
          },
        },
        submitted: {},
      },
    };

    const mod = await Test.createTestingModule({
      imports: [
        WorkflowModule.forRootAsync({
          useFactory: () => ({
            workflows: [guardedDefinition],
            persistence: stubPersistence,
            guards: [],
            guardRegistry: customRegistry,
          }),
        }),
      ],
    }).compile();

    const definitionRegistry = mod.get<WorkflowDefinitionRegistry>(WORKFLOW_DEFINITION_REGISTRY);
    expect(definitionRegistry.has('guarded-async-empty-array-wf')).toBe(true);
  });

  it('throws when forRootAsync useFactory returns both guards and guardRegistry', async () => {
    const { InMemoryGuardRegistry } = await import('@duraflows/core');
    const customRegistry = new InMemoryGuardRegistry();
    customRegistry.register('isVerified', { name: 'isVerified', evaluate: () => true });

    const guardedDefinition: WorkflowDefinition = {
      name: 'guarded-async-conflict-wf',
      initialState: 'draft',
      states: {
        draft: {
          events: {
            submit: { guard: { name: 'isVerified' }, targetState: 'submitted' },
          },
        },
        submitted: {},
      },
    };

    await expect(
      Test.createTestingModule({
        imports: [
          WorkflowModule.forRootAsync({
            useFactory: () => ({
              workflows: [guardedDefinition],
              persistence: stubPersistence,
              guards: [{ name: 'isVerified', evaluate: () => false }],
              guardRegistry: customRegistry,
            }),
          }),
        ],
      }).compile(),
    ).rejects.toThrow(/cannot supply both `guards` and `guardRegistry`/);
  });

  it('passes the timeoutRetry option from the async factory config to the runtime', async () => {
    await expect(
      Test.createTestingModule({
        imports: [
          WorkflowModule.forRootAsync(
            defaultAsyncOptions({
              useFactory: () => ({
                workflows: [testWorkflow],
                persistence: stubPersistence,
                clock: fixedClock,
                timeoutRetry: { initialDelayMs: 10_000, maxDelayMs: 5_000 },
              }),
            }),
          ),
        ],
      }).compile(),
    ).rejects.toThrow(
      'timeoutRetry.initialDelayMs (10000) must not exceed timeoutRetry.maxDelayMs (5000)',
    );
  });

  it('accepts guards via the async factory config', async () => {
    const guards: WorkflowGuard[] = [{ name: 'isVerified', evaluate: () => true }];

    const guardedDefinition: WorkflowDefinition = {
      name: 'guarded-async-wf',
      initialState: 'draft',
      states: {
        draft: {
          events: {
            submit: { guard: { name: 'isVerified' }, targetState: 'submitted' },
          },
        },
        submitted: {},
      },
    };

    const module = await Test.createTestingModule({
      imports: [
        WorkflowModule.forRootAsync({
          useFactory: () => ({
            workflows: [guardedDefinition],
            persistence: stubPersistence,
            guards,
          }),
        }),
      ],
    }).compile();

    const definitionRegistry = module.get<WorkflowDefinitionRegistry>(WORKFLOW_DEFINITION_REGISTRY);
    expect(definitionRegistry.has('guarded-async-wf')).toBe(true);
  });

  it('defaults the clock to the system clock when the async factory config omits clock', async () => {
    const before = new Date();

    const mod = await Test.createTestingModule({
      imports: [
        WorkflowModule.forRootAsync({
          commands: [{ name: 'test-ship', useClass: TestShipCommand }],
          useFactory: () => ({
            workflows: [testWorkflow],
            persistence: stubPersistence,
            // no clock — the module must fall back to the system clock
          }),
        }),
      ],
    }).compile();

    const service = mod.get(WorkflowService);
    const instance = await service.createInstance({ workflowName: 'test-shipping' });

    const after = new Date();
    expect(instance.createdAt).toBeInstanceOf(Date);
    expect(instance.createdAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(instance.createdAt.getTime()).toBeLessThanOrEqual(after.getTime());

    await mod.close();
  });

  it('forwards observers returned from forRootAsync useFactory config to WorkflowRuntime', async () => {
    const captured: { state: string }[] = [];

    const definition: WorkflowDefinition = {
      name: 'nestjs-async-observer-wf',
      initialState: 'ready',
      states: { ready: {} },
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [
        WorkflowModule.forRootAsync({
          useFactory: () => ({
            workflows: [definition],
            persistence: stubPersistence,
            clock: fixedClock,
            observers: [
              {
                name: 'nestjs-async-test-observer',
                onEnter: (event: StateEnterEvent) => {
                  captured.push({ state: event.state });
                },
              },
            ],
          }),
        }),
      ],
    }).compile();

    const runtime = moduleRef.get<WorkflowRuntime>(WORKFLOW_RUNTIME);
    await runtime.createInstance({ workflowName: 'nestjs-async-observer-wf' });

    expect(captured).toEqual([{ state: 'ready' }]);

    await moduleRef.close();
  });
  // NestJS 12 runs a module's onModuleInit hooks level by level through the
  // dependency hierarchy, where NestJS 11 fired them concurrently. These tests
  // pin the ordering duraflows sees so a change between majors fails loudly.
  describe('lifecycle hook ordering', () => {
    // Characterization, not a contract: WorkflowModule is global, and Nest gives
    // global modules Number.MAX_VALUE distance, so their hooks run BEFORE those
    // of every non-global module (NestJS 11 and 12 alike). runtime.initialize()
    // therefore cannot rely on an imported module's onModuleInit having run.
    it("runs runtime.initialize() before an imported non-global module's onModuleInit", async () => {
      const events: string[] = [];

      @Injectable()
      class DatabaseConnection implements OnModuleInit {
        async onModuleInit(): Promise<void> {
          events.push('db:onModuleInit');
        }
      }

      @Module({ providers: [DatabaseConnection], exports: [DatabaseConnection] })
      class DatabaseModule {}

      const mod = await Test.createTestingModule({
        imports: [
          WorkflowModule.forRootAsync<[DatabaseConnection]>({
            imports: [DatabaseModule],
            inject: [DatabaseConnection],
            useFactory: (db) => {
              expect(db).toBeInstanceOf(DatabaseConnection);
              return {
                workflows: [testWorkflow],
                persistence: {
                  ...stubPersistence,
                  definitionStore: {
                    ensure: async (record) => {
                      events.push('runtime:initialize');
                      return { ...record, registeredAt: new Date() };
                    },
                    findByNameAndVersion: async () => null,
                    listVersions: async () => [],
                  },
                },
                clock: fixedClock,
              };
            },
            commands: [{ name: 'test-ship', useClass: TestShipCommand }],
          }),
        ],
      }).compile();

      await mod.init();

      expect(events).toEqual(['runtime:initialize', 'db:onModuleInit']);
      await mod.close();
    });

    it('initializes when an explicitly registered command has its own onModuleInit', async () => {
      const events: string[] = [];

      @Injectable()
      class WarmUpShipCommand implements WorkflowCommand, OnModuleInit {
        async onModuleInit(): Promise<void> {
          await new Promise((resolve) => setTimeout(resolve, 5));
          events.push('command:init');
        }

        async execute(
          _subject: unknown,
          _context: WorkflowExecutionContext,
        ): Promise<CommandResult> {
          return { ok: true, code: 'SHIPPED' };
        }
      }

      const mod = await Test.createTestingModule({
        imports: [
          WorkflowModule.forRootAsync({
            commands: [{ name: 'test-ship', useClass: WarmUpShipCommand }],
            useFactory: () => ({
              workflows: [testWorkflow],
              persistence: {
                ...stubPersistence,
                definitionStore: {
                  ensure: async (record) => {
                    events.push('runtime:initialize');
                    return { ...record, registeredAt: new Date() };
                  },
                  findByNameAndVersion: async () => null,
                  listVersions: async () => [],
                },
              },
              clock: fixedClock,
            }),
          }),
        ],
      }).compile();

      await expect(mod.init()).resolves.toBeDefined();

      expect(events).toEqual(expect.arrayContaining(['command:init', 'runtime:initialize']));
      const registry = mod.get<WorkflowCommandRegistry>(WORKFLOW_COMMAND_REGISTRY);
      expect(registry.get('test-ship')).toBeInstanceOf(WarmUpShipCommand);
      await mod.close();
    });
  });
});
