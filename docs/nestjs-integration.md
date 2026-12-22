# NestJS Integration

For opt-in command checkpoints, worker retries and recovery across process restarts, see [Durable command progress](durable-execution.md). The single-transaction behavior described below applies to synchronous `triggerEvent()` calls.

The `@duraflows/nestjs` package provides a NestJS module that wires the workflow runtime into dependency injection with services, optional REST controllers, and DI-backed command resolution.

## Installation

```bash
pnpm add @duraflows/nestjs @duraflows/core

# If using the built-in pg adapter:
pnpm add @duraflows/pg pg

# If using REST controllers (enableControllers: true):
pnpm add class-validator class-transformer
```

`@duraflows/nestjs` does **not** depend on `@duraflows/pg`. You choose your persistence adapter.

### Compatibility

`@duraflows/nestjs` supports **NestJS 11 and 12** (`@nestjs/common` / `@nestjs/core` peer range `^11.0.0 || ^12.0.0`), from both CommonJS and ESM applications. CI runs the package's tests and a packed-`dist` smoke test (through both `require()` and `import`) against NestJS `11.0.0`, the latest 11.x, and the latest 12.x.

- `@duraflows/*` packages are ESM-only, like NestJS 12's. A CommonJS app loads them through Node's `require(esm)`, which is unflagged from **Node.js 22.12** (earlier Node.js 22 releases need `--experimental-require-module`). Since 8.0.0 this floor applies on NestJS 11 too, not just NestJS 12. `require()` and `import` load the same copy, so `@Catch(WorkflowError)`, `instanceof` checks and the module's DI tokens work across both.
- For tests, Vitest is recommended: it loads ES modules natively, and Vitest 4.1+ emits the decorator metadata NestJS needs with no configuration. See [Test runner](getting-started.md#test-runner-vitest-recommended). Jest on CommonJS needs extra setup: either Node.js 24.9+ with `NODE_OPTIONS=--experimental-vm-modules`, or ts-jest transforming `@duraflows/*`. See [Jest](getting-started.md#jest).
- Moving an app from NestJS 11 to 12 needs no duraflows changes: the module API, the REST controllers, the `ValidationPipe`-based DTOs, and the exception filter behave the same on both.

## @WorkflowCommand Decorator

The `@WorkflowCommand("name")` decorator auto-registers command handlers via NestJS discovery, eliminating the need to manually list them in the `commands` array.

```ts
import { WorkflowCommand } from '@duraflows/nestjs';
import type {
  WorkflowCommand as WorkflowCommandInterface,
  CommandResult,
  WorkflowExecutionContext,
} from '@duraflows/core';

@WorkflowCommand('chargePayment')
export class ChargePaymentCommand implements WorkflowCommandInterface {
  constructor(private readonly paymentGateway: PaymentGateway) {}

  async execute(subject: unknown, context: WorkflowExecutionContext): Promise<CommandResult> {
    // ...
    return { ok: true, code: 'CHARGED' };
  }
}
```

The decorator:

- Applies `@Injectable()` automatically -- you do not need both decorators. If the class already has its own `@Injectable(...)`, the decorator leaves it alone in either order, so its options (such as `scope`) are kept
- Associates the class with the command name string used in workflow definitions
- Is discovered at module initialization via NestJS `DiscoveryService`

To use decorated commands, add them to the `providers` array of your module (or any imported module):

```ts
@Module({
  imports: [
    WorkflowModule.forRoot({
      workflows: [orderWorkflow],
      persistence: pgWorkflowProviders(pool),
    }),
  ],
  providers: [ChargePaymentCommand, SendEmailCommand],
})
export class AppModule {}
```

No `commands` array needed -- the module discovers the decorated classes automatically.

Discovered commands are resolved by the provider's DI token, so a custom-token provider works too:

```ts
providers: [{ provide: "CHARGE_PAYMENT", useClass: ChargePaymentCommand }],
```

A `useExisting` alias is not counted as a second registration: the provider it points to is the one discovered. Each command name must still map to exactly one provider, so listing both `ChargePaymentCommand` and `{ provide: "CHARGE_PAYMENT", useClass: ChargePaymentCommand }` (two separate instances) fails startup with a duplicate-name error. `useFactory` and `useValue` providers are not supported: Nest only knows a factory's class once the factory has run, which may be after discovery, and whether a `useValue` instance is discovered depends on the NestJS major version, so prefer `useClass`.

Commands must be singleton-scoped (the default). A command class marked `@Injectable({ scope: Scope.TRANSIENT })` or `Scope.REQUEST` still registers, but resolving it when a transition runs throws a `WorkflowError` saying that workflow command providers must be singleton-scoped. That holds whichever way round you stack `@WorkflowCommand` and `@Injectable`. In 8.0.0 and earlier, writing `@WorkflowCommand` above `@Injectable({ scope })` silently dropped the scope and turned the command into a singleton.

### Mixed Mode

You can mix decorated and explicit commands. This is useful when some commands come from external modules where you can't add the decorator:

```ts
WorkflowModule.forRoot({
  workflows: [orderWorkflow],
  commands: [
    { name: "legacyExport", useClass: LegacyExportCommand },  // explicit
  ],
  persistence: pgWorkflowProviders(pool),
}),
```

If the same command name is registered both explicitly and via decorator, the module throws `WorkflowError` at startup to prevent ambiguity.

### Naming Note

The `@WorkflowCommand` decorator and the `WorkflowCommand` interface from core share the same name. Import the interface from `@duraflows/core` directly:

```ts
import { WorkflowCommand } from '@duraflows/nestjs'; // decorator
import type { WorkflowCommand as WorkflowCommandInterface } from '@duraflows/core'; // interface
```

## WorkflowModule

### forRoot()

Synchronous module configuration.

```ts
import { WorkflowModule } from '@duraflows/nestjs';

@Module({
  imports: [
    WorkflowModule.forRoot({
      workflows: [orderWorkflow, ticketWorkflow],
      commands: [
        { name: 'chargePayment', useClass: ChargePaymentCommand },
        { name: 'sendEmail', useClass: SendEmailCommand },
      ],
      persistence: pgWorkflowProviders(pool),
      clock: { now: () => new Date() }, // optional, defaults to real clock
      enableControllers: true, // optional, defaults to false
    }),
  ],
})
export class AppModule {}
```

**WorkflowModuleOptions:**

| Property            | Type                            | Required | Description                                                                                                                                                                                                                                                                                                      |
| ------------------- | ------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflows`         | `WorkflowDefinition[]`          | Yes      | Workflow definitions to register                                                                                                                                                                                                                                                                                 |
| `commands`          | `WorkflowCommandRegistration[]` | No       | Explicit command handler registrations. Optional if using `@WorkflowCommand` decorator.                                                                                                                                                                                                                          |
| `guards`            | `WorkflowGuard[]`               | No       | Guard implementations. Registered into an `InMemoryGuardRegistry` at module bootstrap. See [Guards](#guards).                                                                                                                                                                                                    |
| `guardRegistry`     | `WorkflowGuardRegistry`         | No       | Prebuilt guard registry. Mutually exclusive with `guards`. Use when you need a custom registry implementation.                                                                                                                                                                                                   |
| `observers`         | `WorkflowObserver[]`            | No       | Lifecycle observers registered with the runtime. See [Observers](#observers).                                                                                                                                                                                                                                    |
| `persistence`       | `WorkflowPersistenceProvider`   | Yes      | Persistence implementations (instance store, history store, transaction runner)                                                                                                                                                                                                                                  |
| `clock`             | `WorkflowClock`                 | No       | Custom clock. Defaults to `{ now: () => new Date() }`                                                                                                                                                                                                                                                            |
| `timeoutRetry`      | `WorkflowTimeoutRetryOptions`   | No       | How timeout failures are retried and parked: `{ initialDelayMs?, maxDelayMs?, maxAttempts? }`. See [Retries and parking](./core-runtime.md#retries-and-parking).                                                                                                                                                 |
| `onUnresolvable`    | `"fail" \| "warn"`              | No       | What module init does when a stored definition version that still has active instances references an unregistered command or guard, or is structurally invalid: `"fail"` (default) fails startup, `"warn"` logs and continues. See [Startup executability check](./core-runtime.md#startup-executability-check). |
| `maxOnEnterDepth`   | `number`                        | No       | Maximum `onEnter` chain depth per event. Default 10.                                                                                                                                                                                                                                                             |
| `enableControllers` | `boolean`                       | No       | If `true`, registers REST controllers. Defaults to `false`                                                                                                                                                                                                                                                       |

### forRootAsync()

Asynchronous module configuration for cases where options depend on other providers. The interface is split: `commands` and `enableControllers` are static fields on the options object (available at module-setup time), while `useFactory` returns the async-resolved config (`workflows`, `persistence`, `clock`, `observers`, `timeoutRetry`). Observers belong in `useFactory` so they can be composed from injected services.

```ts
@Module({
  imports: [
    WorkflowModule.forRootAsync({
      imports: [ConfigModule, AuditModule],
      commands: [{ name: 'chargePayment', useClass: ChargePaymentCommand }],
      enableControllers: true,
      useFactory: (config: ConfigService, auditService: AuditService) => ({
        workflows: [orderWorkflow],
        persistence: pgWorkflowProviders(
          new Pool({ connectionString: config.get('DATABASE_URL') }),
        ),
        observers: [
          {
            name: 'audit',
            onEnter: (event) => auditService.record(event),
          },
        ],
      }),
      inject: [ConfigService, AuditService],
    }),
  ],
})
export class AppModule {}
```

**WorkflowModuleAsyncOptions:**

| Property            | Type                                       | Required | Description                                                                                                        |
| ------------------- | ------------------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `imports`           | `Type<unknown>[]`                          | No       | Modules to import (for injection)                                                                                  |
| `commands`          | `WorkflowCommandRegistration[]`            | No       | Explicit command handler registrations (static, not from factory). Optional if using `@WorkflowCommand` decorator. |
| `enableControllers` | `boolean`                                  | No       | If `true`, registers REST controllers. Defaults to `false` (static, not from factory)                              |
| `useFactory`        | `(...args) => WorkflowModuleFactoryConfig` | Yes      | Factory returning async-resolved config                                                                            |
| `inject`            | `InjectionToken[]`                         | No       | Tokens to inject into the factory                                                                                  |

**WorkflowModuleFactoryConfig** (returned by `useFactory`):

| Property          | Type                          | Required | Description                                                                                                                                                      |
| ----------------- | ----------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflows`       | `WorkflowDefinition[]`        | Yes      | Workflow definitions to register                                                                                                                                 |
| `persistence`     | `WorkflowPersistenceProvider` | Yes      | Persistence implementations                                                                                                                                      |
| `clock`           | `WorkflowClock`               | No       | Custom clock. Defaults to `{ now: () => new Date() }`                                                                                                            |
| `observers`       | `WorkflowObserver[]`          | No       | Lifecycle observers. Return them from the factory to compose from injected services.                                                                             |
| `timeoutRetry`    | `WorkflowTimeoutRetryOptions` | No       | How timeout failures are retried and parked: `{ initialDelayMs?, maxDelayMs?, maxAttempts? }`. See [Retries and parking](./core-runtime.md#retries-and-parking). |
| `onUnresolvable`  | `"fail" \| "warn"`            | No       | See [`WorkflowModuleOptions.onUnresolvable`](#forroot).                                                                                                          |
| `maxOnEnterDepth` | `number`                      | No       | Maximum `onEnter` chain depth per event. Default 10.                                                                                                             |

#### Breaking change: observers moved into useFactory (v0.6.0)

In v0.6.0, `observers` was removed from the top-level `WorkflowModuleAsyncOptions` and must now be returned from `useFactory` as part of `WorkflowModuleFactoryConfig`. This allows observers to reference services from the DI container.

```ts
// BEFORE (v0.5.x) — no longer works
WorkflowModule.forRootAsync({
  observers: [myObserver], // removed from top-level
  useFactory: () => ({ workflows: [...], persistence: ... }),
});

// AFTER (v0.6.0+) — correct
WorkflowModule.forRootAsync({
  useFactory: (auditService: AuditService) => ({
    workflows: [...],
    persistence: ...,
    observers: [myObserver], // now part of factory return value
  }),
  inject: [AuditService],
});
```

**Migration:** move the `observers` array from the top level of `forRootAsync(...)` into the object returned by `useFactory`. No other changes are required. The synchronous `forRoot` is unaffected — it continues to accept `observers` as a top-level option.

## Observers

Observers receive lifecycle events fired by the workflow runtime after a state transition is committed. They are registered via the `observers` option on `WorkflowModuleOptions` (for `forRoot`) or returned from `useFactory` (for `forRootAsync`).

**Semantics:**

- Fired post-commit — the database write has already committed before observers run, and nothing fires for a transaction that rolls back, whenever duraflows or an owner helper (`PgTransactionContext.transaction`, `KyselyTransactionContext.transaction`) owns the `COMMIT`. Under a bare `run()` seed or `kyselyWorkflowProvidersFromTransaction`, observers fire before your `COMMIT` (see [Firing semantics](./core-runtime.md#firing-semantics))
- At-most-once — an observer that throws does not retry
- Sequential — observers run one after another in registration order
- Error-contained — a thrown error is logged via `console.warn` and does not affect workflow correctness or the transaction result

**`WorkflowObserver` interface:**

```ts
interface WorkflowObserver {
  readonly name: string;
  onEnter?(event: StateEnterEvent): void | Promise<void>;
}
```

**`StateEnterEvent` fields:**

| Field             | Type                                | Description                                                                                                                                                                                                    |
| ----------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflowName`    | `string`                            | Name of the workflow definition                                                                                                                                                                                |
| `instanceUuid`    | `string`                            | UUID of the workflow instance                                                                                                                                                                                  |
| `state`           | `string`                            | The state the instance just entered (same as `toState`)                                                                                                                                                        |
| `fromState`       | `string \| null`                    | Prior state (null on initial-state entry from `createInstance`)                                                                                                                                                |
| `toState`         | `string`                            | State entered                                                                                                                                                                                                  |
| `transitionUuid`  | `string`                            | UUID identifying this state entry. All commands running on entry to this state share this UUID; a fresh UUID is generated when the chain transitions to a new state                                            |
| `triggerEvent`    | `string \| null`                    | `null` for the initial-state entry (`createInstance`); `"onEnter"` for each onEnter-chain hop after that; the event name for an event- or timeout-triggered transition; `"$migrated"` for a migration (v7.1.0) |
| `context`         | `Readonly<Record<string, unknown>>` | Deep-cloned + deep-frozen snapshot of instance context at event time — safe to retain indefinitely                                                                                                             |
| `metadata`        | `Readonly<Record<string, unknown>>` | Deep-cloned + deep-frozen snapshot of instance metadata                                                                                                                                                        |
| `triggerMetadata` | `Readonly<Record<string, unknown>>` | Deep-cloned + deep-frozen snapshot of caller-supplied trigger metadata                                                                                                                                         |
| `occurredAt`      | `Date`                              | Timestamp when the event was constructed                                                                                                                                                                       |

**Example — forRoot:**

```typescript
@Module({
  imports: [
    WorkflowModule.forRoot({
      workflows: [myDefinition],
      persistence: myPersistenceProvider,
      observers: [
        {
          name: 'audit',
          onEnter: async (event) => {
            // post-commit, at-most-once
            await auditLog.record(event);
          },
        },
      ],
    }),
  ],
})
export class AppModule {}
```

**Example — forRootAsync (observers from DI):**

```typescript
WorkflowModule.forRootAsync({
  useFactory: (auditService: AuditService) => ({
    workflows: [myDefinition],
    persistence: myPersistence,
    observers: [
      {
        name: 'audit',
        onEnter: (event) => auditService.record(event),
      },
    ],
  }),
  inject: [AuditService],
});
```

## Guards

Pass guard implementations via the `guards` option:

```ts
WorkflowModule.forRoot({
  workflows: [/* ... */],
  guards: [
    {
      name: 'submitterIsVerified',
      evaluate: (_subject, ctx) => ctx.context.submitterVerified === true,
    },
  ],
  persistence,
});
```

Or supply a prebuilt registry via `guardRegistry`.

> **Note on bootstrap validation.** When you use the `guards` array, guard names referenced from definitions are validated at module bootstrap and an unresolved ref fails registration with `WorkflowDefinitionError`. When you supply your own `guardRegistry` instead, this bootstrap check is skipped — the runtime cannot enumerate names from a custom registry — and unresolved refs surface only when the event fires (as a `WorkflowError`). If you need bootstrap-time validation with a custom registry, use the `guards` array form, or resolve refs yourself before module setup.

## WorkflowCommandRegistration

Maps a command name to a NestJS-managed class. Used for explicit registration via the `commands` array. For most cases, prefer the [`@WorkflowCommand` decorator](#workflowcommand-decorator) instead.

```ts
interface WorkflowCommandRegistration {
  name: string;
  useClass: Type<WorkflowCommand>;
}
```

The class is registered as a NestJS provider and resolved from the DI container. This means your command handlers can inject other services:

```ts
@Injectable()
class ChargePaymentCommand implements WorkflowCommand<Order> {
  constructor(
    private readonly paymentGateway: PaymentGateway,
    private readonly logger: LoggerService,
  ) {}

  async execute(subject: Order, context: WorkflowExecutionContext): Promise<CommandResult> {
    this.logger.log(`Charging order ${subject.id}`);
    // ...
  }
}
```

## Services

### WorkflowService

The primary application-facing service. Inject it into your services/controllers:

```ts
import { Injectable } from '@nestjs/common';
import { WorkflowService } from '@duraflows/nestjs';

@Injectable()
export class OrderService {
  constructor(private readonly workflowService: WorkflowService) {}
}
```

**Methods:**

| Method                                 | Parameters                    | Returns                               | Description                                                                                                                                                                                                                               |
| -------------------------------------- | ----------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createInstance(input)`                | `CreateWorkflowInstanceInput` | `Promise<WorkflowInstance>`           | Create a new workflow instance                                                                                                                                                                                                            |
| `triggerEvent(input)`                  | `TriggerWorkflowEventInput`   | `Promise<WorkflowExecutionResult>`    | Trigger an event on an instance                                                                                                                                                                                                           |
| `getAvailableEvents(input)`            | `GetAvailableEventsInput`     | `Promise<AvailableWorkflowEvent[]>`   | Get events available for an instance                                                                                                                                                                                                      |
| `getInstance(uuid)`                    | `string`                      | `Promise<WorkflowInstance \| null>`   | Get instance by UUID                                                                                                                                                                                                                      |
| `getHistory(uuid, options?)`           | `string, { limit?, offset? }` | `Promise<WorkflowHistoryRecord[]>`    | Get history for an instance                                                                                                                                                                                                               |
| `listDefinitionVersions(workflowName)` | `string`                      | `Promise<DefinitionVersionSummary[]>` | Stored versions and active-instance counts for a workflow. Delegates to `runtime.listDefinitionVersions()`; throws `WorkflowError` without a `definitionStore`. See [`listDefinitionVersions`](./core-runtime.md#listdefinitionversions). |
| `migrateInstances(input)`              | `MigrateInstancesInput`       | `Promise<MigrateInstancesResult>`     | Move instances between stored definition versions. Delegates to `runtime.migrateInstances()`; no HTTP endpoint exposes it. See [`migrateInstances`](./core-runtime.md#migrateinstances).                                                  |
| `getHandle(uuid)`                      | `string`                      | `WorkflowHandle`                      | Get a thin proxy handle (sync, no DB call)                                                                                                                                                                                                |

**Example using WorkflowHandle (recommended):**

```ts
@Injectable()
export class OrderService {
  constructor(private readonly workflowService: WorkflowService) {}

  private getWorkflowHandle(order: Order): WorkflowHandle {
    return this.workflowService.getHandle(order.workflowInstanceUuid);
  }

  async createOrder(data: CreateOrderDto) {
    const order = await this.orderRepo.create(data);

    const instance = await this.workflowService.createInstance({
      workflowName: 'order',
      metadata: { orderId: order.uuid },
    });

    await this.orderRepo.setWorkflowInstanceUuid(order.uuid, instance.uuid);
    return order;
  }

  async processPayment(orderUuid: string) {
    const order = await this.orderRepo.findByUuid(orderUuid);
    const handle = this.getWorkflowHandle(order);

    return handle.triggerEvent('PaymentReceived', { subject: order });
  }

  async getOrderStatus(orderUuid: string) {
    const order = await this.orderRepo.findByUuid(orderUuid);
    const handle = this.getWorkflowHandle(order);

    const instance = await handle.getInstance();
    return instance?.currentState;
  }

  async getOrderHistory(orderUuid: string) {
    const order = await this.orderRepo.findByUuid(orderUuid);
    const handle = this.getWorkflowHandle(order);

    return handle.getHistory({ limit: 50, offset: 0 });
  }

  async getAvailableActions(orderUuid: string) {
    const order = await this.orderRepo.findByUuid(orderUuid);
    const handle = this.getWorkflowHandle(order);

    return handle.getAvailableEvents();
  }
}
```

### WorkflowTimeoutService

Processes expired workflow instances. Typically called from a scheduled task.

```ts
import { WorkflowTimeoutService } from '@duraflows/nestjs';
```

**Methods:**

| Method                            | Parameters                                  | Returns                                  | Description                                                           |
| --------------------------------- | ------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------- |
| `processExpiredWorkflows(limit?)` | `number` (optional)                         | `Promise<ProcessExpiredWorkflowsResult>` | Returns `{ processed, rejected, businessFailed, failed, parked }`     |
| `findParkedTimeouts(input?)`      | `{ limit?: number; workflowName?: string }` | `Promise<WorkflowInstance[]>`            | Instances parked after repeated timeout failures, oldest-parked first |
| `rearmTimeout(uuid)`              | `string`                                    | `Promise<WorkflowInstance>`              | Clear an instance's timeout retry state so the next sweep retries it  |

**Example with @nestjs/schedule:**

```ts
import { Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { WorkflowTimeoutService } from '@duraflows/nestjs';

@Injectable()
export class TimeoutScheduler {
  constructor(private readonly timeoutService: WorkflowTimeoutService) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async processTimeouts() {
    const result = await this.timeoutService.processExpiredWorkflows(100);
    if (result.processed > 0) {
      console.log(`Processed ${result.processed} expired workflows`);
    }
    if (result.failed.length > 0) {
      console.warn(`Failed: ${result.failed.map((f) => f.uuid).join(', ')}`);
    }
  }
}
```

## REST Controllers

When `enableControllers: true` is set, five controllers are registered. All controller inputs are validated with DTOs using `class-validator` and `ValidationPipe` (`transform: true`, `whitelist: true`).

> **Security:** the controllers ship **without authentication**. They expose instance creation, arbitrary event triggering, full history reads, durable execution enqueue and inspection, and these administrative/operator routes: `POST /workflows/timeouts/process` and `POST /workflows/executions/process` (bulk processing), `POST /workflows/executions/:executionUuid/retry` and `POST /workflows/executions/:executionUuid/cancel`. Apply your own auth guards and rate limiting before enabling them in production, e.g. a global `APP_GUARD` or guards bound per controller. `triggerEvent` responses include each command's `CommandResult` verbatim, so command authors must not place sensitive data in `CommandResult.error` / `message` if the controllers are enabled.

### WorkflowInstanceController

**Create a workflow instance:**

```
POST /workflows
```

Request body:

```json
{
  "workflowName": "order",
  "metadata": { "orderId": "ORD-123" },
  "context": {}
}
```

Response: `WorkflowInstance`

```json
{
  "uuid": "a1b2c3d4-...",
  "workflowName": "order",
  "currentState": "new",
  "version": 0,
  "definitionVersion": 1,
  "expiresAt": null,
  "timeoutRetry": null,
  "lastTransitionAt": "2026-03-27T00:00:00.000Z",
  "context": {},
  "metadata": { "orderId": "ORD-123" },
  "createdAt": "2026-03-27T00:00:00.000Z",
  "updatedAt": "2026-03-27T00:00:00.000Z"
}
```

**Get a workflow instance by UUID:**

```
GET /workflows/:uuid
```

Response: `WorkflowInstance` (same shape as above). Returns `404` if not found.

Once a timeout attempt has failed, `timeoutRetry` is `{ attempts, lastError, retryAt, parkedAt }` instead of `null`. `timeoutRetry.lastError` carries the raw error message, which may include internal details, so consider that before exposing these endpoints publicly.

### WorkflowEventController

**Trigger an event:**

```
POST /workflows/:workflowInstanceUuid/events/:eventName
```

Request body:

```json
{
  "triggerMetadata": {
    "source": "user",
    "actor": "550e8400-e29b-41d4-a716-446655440000"
  },
  "subject": { "orderId": "ORD-123" }
}
```

Response: `WorkflowExecutionResult`

```json
{
  "outcome": "success",
  "fromState": "new",
  "toState": "exportable",
  "commandResults": [],
  "historyUuid": "7c9e6679-7425-40de-944b-e07fc1f90ae7"
}
```

### WorkflowQueryController

**Get available events:**

```
GET /workflows/:workflowInstanceUuid/events
```

Response: `AvailableWorkflowEvent[]`

```json
[
  {
    "eventName": "PaymentReceived",
    "targetState": "exportable",
    "hasCommands": false,
    "hasTimeout": false
  }
]
```

**Get history:**

```
GET /workflows/:workflowInstanceUuid/history?limit=50&offset=0
```

Response: `WorkflowHistoryRecord[]`

```json
[
  {
    "workflowInstanceUuid": "...",
    "fromState": "new",
    "eventName": "PaymentReceived",
    "toState": "exportable",
    "outcome": "success",
    "commandResultsJson": [],
    "triggerMetadata": { "source": "user", "actor": "..." }
  }
]
```

### WorkflowTimeoutController

**Process expired workflows:**

```
POST /workflows/timeouts/process?limit=100
```

Response:

```json
{
  "processed": 5,
  "failed": []
}
```

### WorkflowExecutionController

Registered with the other controllers; its routes need a persistence provider with durable execution enabled. Without one, every route answers 501 Not Implemented (`DurableExecutionNotSupportedError`). The controller is not left out in that case because `forRootAsync` only learns the persistence provider after module definition, and a 501 says more than a 404. See [Durable command progress](durable-execution.md#nestjs) for the routes. Enqueue (`POST /workflows/:workflowInstanceUuid/executions/:eventName`), inspect (`GET /workflows/executions/:executionUuid`), retry and cancel return a `DurableExecutionResponse`: the stored `DurableWorkflowExecution` without `leaseToken`, the internal fencing token that no public API accepts. `leaseUntil` and all other fields are kept; while `leaseUntil` is in the future, cancel returns 409. `POST /workflows/executions/process` returns `ProcessPendingExecutionsResult` (UUID lists). `WorkflowService.getExecution()` and the other in-process methods still return the full record.

```ts
import type { DurableExecutionResponse } from '@duraflows/nestjs';
```

### Error Responses

All five controllers apply `@UseFilters(WorkflowExceptionFilter)`, which maps domain errors thrown by the runtime to HTTP status codes instead of leaking a generic 500:

| Error class                                              | HTTP status                                                                                                                    |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `WorkflowInstanceNotFoundError`                          | 404 Not Found                                                                                                                  |
| `WorkflowNotFoundError`                                  | 404 Not Found (unknown `workflowName`)                                                                                         |
| `DurableExecutionNotFoundError`                          | 404 Not Found (retry/cancel of an unknown execution, matching `GET`)                                                           |
| `InvalidEventError`                                      | 409 Conflict                                                                                                                   |
| `ConcurrentModificationError`                            | 409 Conflict (the instance changed meanwhile; reload and retry)                                                                |
| `IncompatibleDefinitionError`                            | 409 Conflict (same as `InvalidEventError` -- both mean the instance's state doesn't fit the governing definition)              |
| `IdempotencyConflictError`, `IdempotencyInProgressError` | 409 Conflict                                                                                                                   |
| `WorkflowInstanceBusyError`, `ExecutionLeaseLostError`   | 409 Conflict                                                                                                                   |
| `DurableExecutionStateError`                             | 409 Conflict (retry of an execution that is not parked or can no longer succeed; cancel of a completed or actively leased one) |
| `InvalidArgumentError`                                   | 400 Bad Request                                                                                                                |
| `DurableExecutionNotSupportedError`                      | 501 Not Implemented (`Durable execution is not enabled on this server`; no execution store configured)                         |
| `IdempotencyNotSupportedError`                           | 501 Not Implemented (`Event idempotency is not enabled on this server`; keyed event, no idempotency store)                     |
| Any other `WorkflowError`                                | 500 Internal Server Error (sanitized message; original cause logged server-side)                                               |

On the 500 path the filter logs the message and the stack's `<name>: <message>` head with control characters (CR, LF, other C0/C1 controls, U+2028/U+2029) escaped as `\uXXXX`, and caps the logged message at 2,000 characters, so error text that carries request data cannot forge log lines in a plain-text logger.

## Injection Tokens

For advanced use cases, you can inject individual components using their tokens:

```ts
import {
  WORKFLOW_RUNTIME,
  WORKFLOW_INSTANCE_STORE,
  WORKFLOW_HISTORY_STORE,
  WORKFLOW_COMMAND_REGISTRY,
  WORKFLOW_DEFINITION_REGISTRY,
  WORKFLOW_TRANSACTION_RUNNER,
  WORKFLOW_CLOCK,
  WORKFLOW_DEFINITION_STORE,
} from '@duraflows/nestjs';
```

**Example:**

```ts
@Injectable()
export class CustomService {
  constructor(
    @Inject(WORKFLOW_INSTANCE_STORE)
    private readonly instanceStore: WorkflowInstanceStore,

    @Inject(WORKFLOW_DEFINITION_REGISTRY)
    private readonly definitionRegistry: WorkflowDefinitionRegistry,
  ) {}

  async getWorkflowDefinitions() {
    return this.definitionRegistry.getAll();
  }
}
```

## Re-exports

`@duraflows/nestjs` re-exports the commonly used part of the `@duraflows/core` API -- the definition, runtime and persistence types, the error classes (except `InvalidArgumentError`), `WorkflowRuntime`, `WorkflowHandle`, the validator, compiler, executor and in-memory registry classes, and the observer and guard types -- so most apps can import from a single package:

```ts
// Instead of:
import type { WorkflowDefinition } from '@duraflows/core';
import { WorkflowService } from '@duraflows/nestjs';

// You can do:
import type { WorkflowDefinition } from '@duraflows/nestjs';
import { WorkflowService } from '@duraflows/nestjs';
```

It is not the entire core API. Import anything else from `@duraflows/core` directly -- for example `InvalidArgumentError`, `toMermaidDiagram`, `computeDefinitionHash`, `WorkflowDefinitionStore` / `StoredWorkflowDefinition`, `WorkflowRuntimeOptions`, `ObserverRegistry`, or the adapter helpers `ScopedTransactionContext` and `runAfterCommitCallbacks`. The core `WorkflowCommand` interface isn't re-exported either, since `WorkflowCommand` here is the decorator.

This includes the observer types. Both import paths are valid:

```ts
// Both are equivalent:
import type { WorkflowObserver, StateEnterEvent } from '@duraflows/nestjs';
import type { WorkflowObserver, StateEnterEvent } from '@duraflows/core';
```

## Startup Validation

The NestJS module validates all workflow definitions at startup using `WorkflowValidator` with `knownCommandNames`. This means:

- Any command name referenced in a workflow definition that does not have a registered implementation (neither via `@WorkflowCommand` decorator nor explicit `commands` array) will throw `WorkflowDefinitionError` at startup
- You get immediate feedback on misconfigured command mappings, rather than discovering them at runtime when an event is triggered

```ts
// This will throw WorkflowDefinitionError at module initialization
// because "nonExistentCommand" is not registered anywhere
WorkflowModule.forRoot({
  workflows: [
    {
      name: 'broken',
      initialState: 'start',
      states: {
        start: {
          events: {
            Go: { targetState: 'done', commands: [{ name: 'nonExistentCommand' }] },
          },
        },
        done: {},
      },
    },
  ],
  persistence: pgWorkflowProviders(pool),
});
```

The module also registers a `WorkflowRuntimeInitializer` (implementing `OnModuleInit`) that calls `runtime.initialize()` during module init, so definition snapshots sync at boot rather than on the first workflow operation:

- A definition whose content changed without its `version` being bumped throws `WorkflowDefinitionError` at application startup, instead of surfacing later on the first `createInstance()`, `triggerEvent()`, `processExpiredWorkflows()`, or `rearmTimeout()` call.
- With a `definitionStore` configured, it also runs the [startup executability check](./core-runtime.md#startup-executability-check): if a stored definition version that still has active instances references a command or guard that isn't registered, or its snapshot is structurally invalid, startup fails with `WorkflowDefinitionError` by default. Set `onUnresolvable: "warn"` on `WorkflowModuleOptions` / `WorkflowModuleFactoryConfig` to log instead of failing.
- This is inert when the configured `persistence` has no `definitionStore` — the bundled `pgWorkflowProviders()` and `kyselyWorkflowProviders()` always supply one, so it applies automatically whenever you use either.

Because `WorkflowRuntimeInitializer.onModuleInit` awaits the full `initialize()`, a failing executability check with `onUnresolvable: "fail"` (the default) stops the app from booting at all — so `WorkflowService.migrateInstances()` is never reached through it, even though `migrateInstances()` itself only awaits the definition sync (see [`migrateInstances()`](./core-runtime.md#migrateinstances)). Either run the migration from a one-off script that builds its own `WorkflowRuntime` against the same persistence, definitions and **observers** as the app and calls `migrateInstances()` without calling `initialize()` first -- passing the app's own observers means audit and projection observers still see the `$migrated` events -- or deploy temporarily with `onUnresolvable: "warn"`, migrate, then restore `"fail"`.

`WorkflowModule` is a global module, and NestJS runs the lifecycle hooks of global modules **before** those of non-global modules (on both NestJS 11 and 12). So `runtime.initialize()` runs before the `onModuleInit()` of your own modules, including a module you pass to `forRootAsync({ imports })`. The persistence you return from the factory must be usable as soon as it is constructed. A `pg` `Pool` or a Kysely instance is fine, because they connect lazily. A client that only connects in its own `onModuleInit()` is not ready yet.

### Upgrading to 7.0.0

See [Upgrading to 7.0.0](./workflow-definitions.md#upgrading-to-700) for the full checklist (idle instances reverting to older versions' rules, mixed 6.x/7.0 workers, rollbacks, a pre-upgrade query). In short:

- **Pinned by default.** Existing instances now execute the definition version they were stamped with instead of the latest registered one. Set `versionPolicy: "latest"` on a definition to keep 6.x behavior for that workflow.
- **Custom persistence adapters** must add `WorkflowInstanceStore.countInstances()` and, if they implement `WorkflowDefinitionStore`, `listVersions()`. See [Persistence: Writing a Custom Adapter](./persistence.md#writing-a-custom-adapter).
- **Event names starting with `"$"` are now rejected** by definition validation.
- **Startup fails by default** (with a `definitionStore` configured) if a stored version with active instances references an unregistered command or guard, or is structurally invalid. Set `onUnresolvable: "warn"` to downgrade this to a warning instead of failing application startup.

## NestCommandRegistry

The NestJS module uses `NestCommandRegistry` to resolve command handlers from the DI container:

```ts
class NestCommandRegistry implements WorkflowCommandRegistry {
  constructor(
    moduleRef: ModuleRef,
    // explicit `{ name, useClass }` entries, or discovered `{ name, token }` entries
    registrations: ReadonlyArray<
      WorkflowCommandRegistration | { name: string; token: InjectionToken }
    >,
  );
  get(name: string): WorkflowCommand;
  has(name: string): boolean;
}
```

This is an internal class. You interact with it through `WorkflowModuleOptions.commands` or the `@WorkflowCommand` decorator. The `WorkflowCommandRegistry` interface only exposes `get()` and `has()` -- registration happens at construction time from the merged command registrations (explicit + discovered).

## Event idempotency

Configure persistence with `{ idempotency: true }` after applying optional migration `007_event_idempotency.sql`; both `forRoot` and `forRootAsync` forward its optional store through `WORKFLOW_IDEMPOTENCY_STORE`. `WorkflowService.triggerEvent`, `triggerEventFor`, and handles accept the identity fields. The REST event body supports:

```json
{
  "idempotencyKey": "payment-provider:event_123",
  "idempotencyFingerprint": "payment:pay_456:amount:2500:currency:USD",
  "subject": { "orderId": "ORD-123" }
}
```

First execution and replay return the existing 201 result shape. Conflict and transaction-local reentry return 409; invalid identity fields, including null, return 400. A keyed request without a configured idempotency store returns 501 Not Implemented (a sanitized 500 up to 8.0.0). Identity fields are body fields, not HTTP headers. See [Event idempotency](./event-idempotency.md) for fingerprint limits and outcome semantics.
