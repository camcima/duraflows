# @duraflows/nestjs

[NestJS](https://nestjs.com/) module for [duraflows](https://github.com/camcima/duraflows), providing dependency injection, services, and optional REST controllers for the durable workflow runtime.

Part of the [duraflows](https://github.com/camcima/duraflows) monorepo.

## Features

- Dynamic NestJS module with `forRoot()` and `forRootAsync()` configuration
- Registered as a **global module** -- feature modules can inject `WorkflowService` without re-importing `WorkflowModule.forRoot()`
- `WorkflowService` for creating instances, triggering events, and querying state
- Type-safe `createInstanceFor()` / `triggerEventFor()` variants that narrow `currentState` / `fromState` / `toState` to the state union of a `WorkflowDefinition<TState>`
- `WorkflowTimeoutService` for processing expired workflows
- Optional REST controllers for full HTTP API
- `@WorkflowCommand` decorator with automatic discovery
- `guards` option for registering declarative event preconditions
- Re-exports the commonly used `@duraflows/core` types, errors and classes for convenience (import the rest, e.g. `InvalidArgumentError` or `toMermaidDiagram`, from `@duraflows/core`)

## Installation

```bash
pnpm add @duraflows/core @duraflows/nestjs
```

> **Note:** `@duraflows/core` is a peer dependency — you install it alongside this
> package so your app and the adapter share a single core instance. `@nestjs/common`,
> `@nestjs/core` and `reflect-metadata` are peers too, but any NestJS app
> already has them, so no extra install is normally needed.

You will also need a persistence adapter such as [`@duraflows/pg`](https://www.npmjs.com/package/@duraflows/pg):

```bash
pnpm add @duraflows/pg pg
```

### Compatibility

| NestJS | Supported | Notes                     |
| ------ | --------- | ------------------------- |
| 12.x   | ✅        | NestJS 12 ships ESM-only. |
| 11.x   | ✅        | From `11.0.0`.            |

The same `@duraflows/nestjs` release works on both majors, from both CommonJS and ESM apps. No duraflows changes are needed when you upgrade an app from NestJS 11 to 12.

duraflows packages are ESM-only and need **Node.js ≥ 22.12**. CommonJS apps load them through Node's `require(esm)`, on NestJS 11 as well as 12. Jest on CommonJS needs extra setup; see [Upgrading to 8.0.0](https://github.com/camcima/duraflows/blob/main/docs/getting-started.md#upgrading-to-800-esm-only-packages).

## Quick Start

### Module Registration

```ts
import { Module } from '@nestjs/common';
import { Pool } from 'pg';
import { WorkflowModule } from '@duraflows/nestjs';
import { pgWorkflowProviders } from '@duraflows/pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

@Module({
  imports: [
    WorkflowModule.forRoot({
      workflows: [orderWorkflow],
      commands: [
        { name: 'sendToWarehouse', useClass: SendToWarehouseCommand },
        { name: 'notifyCustomer', useClass: NotifyCustomerCommand },
      ],
      persistence: pgWorkflowProviders(pool),
      enableControllers: true, // optional REST endpoints
    }),
  ],
})
export class AppModule {}
```

### Async Configuration

```ts
WorkflowModule.forRootAsync({
  imports: [ConfigModule],
  useFactory: (config: ConfigService) => ({
    workflows: [orderWorkflow],
    commands: [{ name: 'sendToWarehouse', useClass: SendToWarehouseCommand }],
    persistence: pgWorkflowProviders(new Pool({ connectionString: config.get('DATABASE_URL') })),
  }),
  inject: [ConfigService],
});
```

### Using WorkflowService

```ts
import { Injectable } from '@nestjs/common';
import { WorkflowService } from '@duraflows/nestjs';

@Injectable()
export class OrderService {
  constructor(private readonly workflowService: WorkflowService) {}

  async createOrder(orderData: CreateOrderDto) {
    const instance = await this.workflowService.createInstance({
      workflowName: 'order',
      metadata: { orderId: orderData.id },
    });
    return instance;
  }

  async receivePayment(instanceUuid: string, order: Order) {
    const handle = this.workflowService.getHandle(instanceUuid);
    return handle.triggerEvent('PaymentReceived', { subject: order });
  }

  async getAvailableActions(instanceUuid: string) {
    const handle = this.workflowService.getHandle(instanceUuid);
    return handle.getAvailableEvents();
  }
}
```

### Type-Safe Variants

When you have a typed `WorkflowDefinition<TState>` in hand, use `createInstanceFor` / `triggerEventFor` to narrow `currentState`, `fromState`, and `toState` to the state union instead of `string`:

```ts
import type { WorkflowDefinition } from '@duraflows/nestjs';

type OrderState = 'new' | 'paid' | 'shipped' | 'cancelled';

const orderWorkflow: WorkflowDefinition<OrderState> = {
  name: 'order',
  initialState: 'new',
  states: {
    new: {
      events: { PaymentReceived: { targetState: 'paid' }, Cancel: { targetState: 'cancelled' } },
    },
    paid: { events: { Ship: { targetState: 'shipped' } } },
    shipped: {},
    cancelled: {},
  },
};

// `instance.currentState` is typed as OrderState, not string
const instance = await workflowService.createInstanceFor(orderWorkflow, {
  metadata: { orderId: 'abc' },
});

// `result.fromState` / `result.toState` are typed as OrderState
const result = await workflowService.triggerEventFor(orderWorkflow, {
  workflowInstanceUuid: instance.uuid,
  eventName: 'PaymentReceived',
});
```

`triggerEventFor` does not verify at runtime that the instance belongs to the supplied definition -- the type narrowing is the caller's contract. Pair it with `createInstanceFor` to keep that invariant.

### @WorkflowCommand Decorator

Mark command handlers for automatic discovery:

```ts
import {
  WorkflowCommand as IWorkflowCommand,
  CommandResult,
  WorkflowExecutionContext,
} from '@duraflows/nestjs';
import { WorkflowCommand } from '@duraflows/nestjs';

@WorkflowCommand('sendToWarehouse')
export class SendToWarehouseCommand implements IWorkflowCommand {
  constructor(private readonly warehouseClient: WarehouseClient) {} // NestJS DI works here

  async execute(subject: unknown, ctx: WorkflowExecutionContext): Promise<CommandResult> {
    await this.warehouseClient.ship(ctx.metadata.orderId as string);
    return { ok: true, code: 'SHIPPED' };
  }
}
```

Add the class to any module's `providers`. Commands are resolved by DI token, so a custom-token provider such as `{ provide: "SEND_TO_WAREHOUSE", useClass: SendToWarehouseCommand }` works as well. `useFactory` providers are not supported. Commands must be singleton-scoped: an explicit `@Injectable({ scope: Scope.TRANSIENT })` (or `REQUEST`) is kept in either decorator order, and resolving such a command throws a `WorkflowError`. See [NestJS integration](https://github.com/camcima/duraflows/blob/main/docs/nestjs-integration.md#workflowcommand-decorator).

## REST Controllers

When `enableControllers: true` is set, the following endpoints are registered:

> **Security:** the generated controllers ship **without authentication**. They expose instance creation, arbitrary event triggering, full history reads, durable execution enqueue and inspection, and these administrative/operator routes: `POST /workflows/timeouts/process` and `POST /workflows/executions/process` (bulk processing), `POST /workflows/executions/:executionUuid/retry` and `POST /workflows/executions/:executionUuid/cancel`. Apply your own auth guards and rate limiting before enabling them in production — e.g. a global `APP_GUARD`, or guards bound per controller. Note also that `triggerEvent` responses include each command's `CommandResult` verbatim, so command authors must not place sensitive data in `CommandResult.error` / `message` if the controllers are enabled.

| Controller                    | Endpoints                                                      |
| ----------------------------- | -------------------------------------------------------------- |
| `WorkflowInstanceController`  | Create and retrieve workflow instances                         |
| `WorkflowEventController`     | Trigger events on instances                                    |
| `WorkflowQueryController`     | Query available events and history                             |
| `WorkflowTimeoutController`   | Process expired workflows                                      |
| `WorkflowExecutionController` | Enqueue, inspect, process, retry and cancel durable executions |

`WorkflowExecutionController` is registered with the others. Its routes need persistence with durable execution enabled; without it they answer 501 Not Implemented. A keyed event (`idempotencyKey`) without a configured idempotency store also answers 501.

## Documentation

See the full documentation in the [duraflows repository](https://github.com/camcima/duraflows).

## License

MIT

## Event idempotency

Pass persistence configured with `{ idempotency: true }` to `WorkflowModule.forRoot` or `forRootAsync`, after applying migration `007_event_idempotency.sql`. Services, handles, and the optional REST event controller accept `idempotencyKey` and optional `idempotencyFingerprint`. REST fields go in the JSON body; conflicts return 409. See [the guide](../../docs/event-idempotency.md) for a complete example and retry semantics.

## Optional durable command progress

Enable the execution store in the persistence provider. Both module factory styles accept `durableExecution` retry/lease options. `WorkflowService` exposes acceptance, processing, inspection, retry and cancellation. `WORKFLOW_EXECUTION_STORE` and `WORKFLOW_DEFINITION_STORE` are exported DI tokens; optional execution controllers are included when `enableControllers` is true. Their enqueue, inspect, retry and cancel responses omit the internal `leaseToken` (typed as the exported `DurableExecutionResponse`); `leaseUntil` and all other fields are returned. See [Durable command progress](https://github.com/camcima/duraflows/blob/main/docs/durable-execution.md) for setup, worker polling, downstream idempotency, rollout and recovery limits.
