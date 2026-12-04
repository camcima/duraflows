# Getting Started

## Prerequisites

- Node.js 22.12+
- TypeScript 5.x (5.8+ if you compile CommonJS with `"module": "nodenext"`; see [TypeScript settings](#typescript-settings))
- PostgreSQL 13+ (if using `@duraflows/pg`)

## Installation

Install the packages you need:

```bash
# Core runtime (always required)
pnpm add @duraflows/core

# PostgreSQL adapter (if using pg)
pnpm add @duraflows/pg pg
pnpm add -D @types/pg

# NestJS integration (if using NestJS)
pnpm add @duraflows/nestjs
```

### Module format

All `@duraflows/*` packages are ES modules only. ESM apps `import` them as usual. CommonJS apps, including the default NestJS CLI setup, `require()` them through Node.js's `require(esm)`, which needs no flag from Node.js 22.12. Both paths load the same single copy of each package. Jest needs extra configuration; see [Upgrading to 8.0.0](#upgrading-to-800-esm-only-packages).

## Database Setup

### 1. Create the Tables

You can set up the schema in two ways:

**Option A: Copy the reference migrations**

The `@duraflows/pg` package ships its reference SQL migrations at:

```
node_modules/@duraflows/pg/sql/dbmate/
```

Copy **all** migration files in that directory and apply them in order with your migration tool (dbmate, Flyway, Knex, Prisma, etc.). Applying only the first migration produces an incomplete schema — the current runtime requires the columns added by the later migrations. The migrations use `gen_random_uuid()` (PostgreSQL 13+) for history record UUIDs.

**Option B: Generate a migration with `generateMigrationSql()`**

Use this to choose between `gen_random_uuid()` (PG 13+) and `uuidv7()` (PG 18+, time-ordered):

```ts
import { generateMigrationSql } from "@duraflows/pg";

// For PostgreSQL 18+ (time-ordered UUIDs)
const { up, down } = generateMigrationSql({ uuidStrategy: "uuidv7" });

// For PostgreSQL 13-17 (random UUIDs, the default)
const { up, down } = generateMigrationSql();
```

Paste the returned `up` and `down` SQL into your migration file.

This choice also determines whether `workflow_history` rows written in the same transaction (e.g. an event plus its `onEnter` chain) can be read back in the order they happened -- see [Persistence: Ordering within a multi-hop transition](./persistence.md#ordering-within-a-multi-hop-transition).

---

Both options create three tables:

**`workflow_instances`** -- stores the current state of each workflow instance:

| Column               | Type          | Description                                                                                           |
| -------------------- | ------------- | ----------------------------------------------------------------------------------------------------- |
| `uuid`               | `uuid` (PK)   | Supplied by the application (no DB-side default)                                                      |
| `workflow_name`      | `text`        | References the registered workflow definition                                                         |
| `current_state`      | `text`        | Current state name                                                                                    |
| `version`            | `integer`     | Incremented on each transition                                                                        |
| `definition_version` | `integer`     | The definition version that governs this instance (null on rows created before definition versioning) |
| `expires_at`         | `timestamptz` | Active timeout deadline (null if none)                                                                |
| `last_transition_at` | `timestamptz` | When the last transition occurred                                                                     |
| `context_json`       | `jsonb`       | Mutable workflow context (working memory, writable by commands)                                       |
| `metadata_json`      | `jsonb`       | Immutable identity labels set at creation                                                             |
| `created_at`         | `timestamptz` | Instance creation time                                                                                |
| `updated_at`         | `timestamptz` | Last modification time                                                                                |
| `timeout_attempts`   | `integer`     | Consecutive failed timeout attempts (`0` when the timeout has not failed)                             |
| `timeout_retry_at`   | `timestamptz` | When the timeout sweep may retry a failed timeout (null if none scheduled)                            |
| `timeout_last_error` | `text`        | Message of the most recent timeout failure                                                            |
| `timeout_parked_at`  | `timestamptz` | When the instance was parked after too many timeout failures (null if not parked)                     |

**`workflow_history`** -- immutable audit log of every transition:

| Column                   | Type          | Description                                                                                    |
| ------------------------ | ------------- | ---------------------------------------------------------------------------------------------- |
| `uuid`                   | `uuid` (PK)   | Auto-generated by the database (`gen_random_uuid()` or `uuidv7()` depending on your migration) |
| `workflow_instance_uuid` | `uuid` (FK)   | References `workflow_instances.uuid`                                                           |
| `from_state`             | `text`        | State before the transition                                                                    |
| `event_name`             | `text`        | Event that was triggered                                                                       |
| `to_state`               | `text`        | State after the transition                                                                     |
| `outcome`                | `text`        | `"success"`, `"failure"` or `"guard-rejected"`                                                 |
| `error_message`          | `text`        | Error description (if failure)                                                                 |
| `rejected_by`            | `text`        | Name of the guard that rejected the event (guard-rejected rows only)                           |
| `command_results_json`   | `jsonb`       | Ordered results from commands                                                                  |
| `trigger_metadata_json`  | `jsonb`       | Optional metadata about who/what triggered the transition                                      |
| `definition_version`     | `integer`     | The definition version that governed this transition                                           |
| `created_at`             | `timestamptz` | When this history entry was created                                                            |

**`workflow_definitions`** -- one immutable snapshot per `(workflow_name, version)`, written by `WorkflowRuntime.initialize()` and (since 7.2.0) inside every transaction that stamps an instance with a definition version; see [Definition versions](./workflow-definitions.md#definition-versions):

| Column            | Type           | Description                                 |
| ----------------- | -------------- | ------------------------------------------- |
| `workflow_name`   | `text` (PK)    | Workflow name (primary key with `version`)  |
| `version`         | `integer` (PK) | Definition version                          |
| `content_hash`    | `text`         | Content hash used by the version-bump check |
| `definition_json` | `jsonb`        | The definition snapshot                     |
| `registered_at`   | `timestamptz`  | When this version was first stored          |

### 2. Indexes

The migration creates six indexes:

- `workflow_instances_workflow_name_idx` -- lookup by workflow name
- `workflow_instances_expires_at_idx` -- partial index for timeout processing (only non-null `expires_at`)
- `workflow_instances_timeout_due_idx` -- partial index on `coalesce(timeout_retry_at, expires_at)` for the timeout sweep (skips parked instances)
- `workflow_instances_timeout_parked_idx` -- partial index for listing parked instances
- `workflow_instances_definition_version_idx` -- `(workflow_name, definition_version)`, for counting and migrating instances by definition version
- `workflow_history_instance_created_idx` -- history lookup ordered by `created_at DESC`

## Your First Workflow

### Step 1: Define the Workflow

Create a workflow definition as a plain TypeScript object:

```ts
import type { WorkflowDefinition } from "@duraflows/core";

export const ticketWorkflow: WorkflowDefinition = {
  name: "support-ticket",
  initialState: "open",
  states: {
    open: {
      events: {
        Assign: {
          targetState: "in_progress",
        },
        Close: {
          targetState: "closed",
        },
      },
    },
    in_progress: {
      events: {
        Resolve: {
          targetState: "resolved",
          commands: [{ name: "sendResolutionEmail" }],
        },
        Escalate: {
          targetState: "escalated",
        },
      },
    },
    escalated: {
      events: {
        Resolve: {
          targetState: "resolved",
          commands: [{ name: "sendResolutionEmail" }],
        },
      },
    },
    resolved: {
      events: {
        Reopen: {
          targetState: "open",
        },
        AutoClose: {
          targetState: "closed",
          timeout: { afterDays: 7 },
        },
      },
    },
    closed: {},
  },
};
```

### Step 2: Implement Command Handlers

**With NestJS** -- use the `@WorkflowCommand` decorator to auto-register:

```ts
import { WorkflowCommand } from "@duraflows/nestjs";
import type {
  WorkflowCommand as WorkflowCommandInterface,
  CommandResult,
  WorkflowExecutionContext,
} from "@duraflows/core";

@WorkflowCommand("sendResolutionEmail")
export class SendResolutionEmailCommand implements WorkflowCommandInterface {
  async execute(subject: unknown, context: WorkflowExecutionContext): Promise<CommandResult> {
    const ticket = subject as Ticket;
    await emailService.send({
      to: ticket.customerEmail,
      template: "ticket-resolved",
      data: { ticketId: ticket.id },
    });
    return { ok: true, code: "EMAIL_SENT" };
  }
}
```

**Without NestJS:**

```ts
import type { WorkflowCommand, CommandResult, WorkflowExecutionContext } from "@duraflows/core";

export class SendResolutionEmailCommand implements WorkflowCommand {
  async execute(subject: unknown, context: WorkflowExecutionContext): Promise<CommandResult> {
    const ticket = subject as Ticket;
    await emailService.send({
      to: ticket.customerEmail,
      template: "ticket-resolved",
      data: { ticketId: ticket.id },
    });
    return { ok: true, code: "EMAIL_SENT" };
  }
}
```

### Step 3: Wire It Up

**With NestJS:**

```ts
import { Module } from "@nestjs/common";
import { Pool } from "pg";
import { WorkflowModule } from "@duraflows/nestjs";
import { pgWorkflowProviders } from "@duraflows/pg";
import { ticketWorkflow } from "./workflows/ticket.workflow";
import { SendResolutionEmailCommand } from "./commands/send-resolution-email.command";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

@Module({
  imports: [
    WorkflowModule.forRoot({
      workflows: [ticketWorkflow],
      persistence: pgWorkflowProviders(pool),
    }),
  ],
  providers: [SendResolutionEmailCommand],
})
export class AppModule {}
```

The `@WorkflowCommand("sendResolutionEmail")` decorator on the class handles registration -- no `commands` array needed. See [NestJS Integration](nestjs-integration.md#workflowcommand-decorator) for details.

**Without NestJS:**

```ts
import {
  WorkflowRuntime,
  InMemoryDefinitionRegistry,
  InMemoryCommandRegistry,
  WorkflowValidator,
  WorkflowCompiler,
} from "@duraflows/core";
import { pgWorkflowProviders } from "@duraflows/pg";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const definitionRegistry = new InMemoryDefinitionRegistry({
  validator: new WorkflowValidator(),
  compiler: new WorkflowCompiler(),
});
definitionRegistry.register(ticketWorkflow); // validates + compiles eagerly

const commandRegistry = new InMemoryCommandRegistry();
commandRegistry.register("sendResolutionEmail", new SendResolutionEmailCommand());

const runtime = new WorkflowRuntime({
  definitionRegistry,
  commandRegistry,
  ...pgWorkflowProviders(pool),
  clock: { now: () => new Date() },
});
await runtime.initialize(); // surfaces definition/version errors at boot
```

### Step 4: Create and Transition Instances

```ts
// Create a new ticket workflow instance
const instance = await runtime.createInstance({
  workflowName: "support-ticket",
  metadata: { ticketId: "TK-001" },
});
// instance.currentState === "open"

// Get a handle — binds the UUID, no DB call
const handle = runtime.getHandle(instance.uuid);

// Assign the ticket
const result = await handle.triggerEvent("Assign", {
  subject: ticket,
  triggerMetadata: { source: "user", actor: agentUuid },
});
// result.outcome === "success"
// result.toState === "in_progress"

// Resolve it (executes sendResolutionEmail command)
const resolveResult = await handle.triggerEvent("Resolve", {
  subject: ticket,
  triggerMetadata: { source: "user", actor: agentUuid },
});
// resolveResult.toState === "resolved"
// resolveResult.commandResults[0].ok === true
```

### Step 5: Process Timeouts

The resolved state has a 7-day auto-close timeout. Run the timeout processor periodically:

```ts
// Process up to 100 expired instances
const result = await runtime.processExpiredWorkflows({ limit: 100 });
console.log(`Processed ${result.processed}, guard-rejected ${result.rejected}`);
if (result.failed.length > 0) {
  console.warn(`Failed: ${result.failed.map((f) => f.uuid).join(", ")}`);
}
```

In NestJS, use a cron job:

```ts
import { Injectable } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { WorkflowTimeoutService } from "@duraflows/nestjs";

@Injectable()
export class TimeoutScheduler {
  constructor(private readonly timeoutService: WorkflowTimeoutService) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async handle() {
    await this.timeoutService.processExpiredWorkflows(100);
  }
}
```

### Auto-Transitions with onEnter

States can define `onEnter` to automatically execute commands and/or transition when entered. This is useful for intermediate processing states:

```ts
states: {
  validating: {
    onEnter: {
      targetState: "validated",
      errorState: "validation_failed",
      commands: [{ name: "runValidation" }],
    },
  },
  validated: { /* ... */ },
  validation_failed: { /* ... */ },
}
```

When a workflow enters `validating` (via any event or timeout), the `runValidation` command executes automatically. If it succeeds, the workflow transitions to `validated`. If it fails, it goes to `validation_failed`. See [onEnter](workflow-definitions.md#workflowonenterdefinition) for details.

## Next Steps

- [Workflow Definitions](workflow-definitions.md) -- deep dive into states, events, commands, timeouts, context, metadata, and onEnter
- [Core Runtime API](core-runtime.md) -- full API reference
- [Persistence](persistence.md) -- custom adapters for Prisma, Drizzle, etc.
- [NestJS Integration](nestjs-integration.md) -- module configuration, services, controllers
- [Error Handling](error-handling.md) -- error types and recovery strategies

## Retry a webhook safely

Apply optional migration `007_event_idempotency.sql` and configure your persistence with `{ idempotency: true }`. Use the provider's webhook event ID for every retry of that occurrence:

```ts
await handle.triggerEvent("PaymentReceived", {
  subject: order,
  idempotencyKey: "payment-provider:event_123",
});
```

A duplicate returns the committed original result, even after the workflow changes states. Different business attempts need new keys. Supply `idempotencyFingerprint` if you need conflicting-input detection; the library does not automatically compare subjects. Read [Event idempotency](./event-idempotency.md) before enabling it.

## Upgrading to 8.0.0: ESM-only packages

8.0.0 ships `@duraflows/core`, `@duraflows/pg`, `@duraflows/kysely` and `@duraflows/nestjs` as ES modules only and raises `engines.node` from `>=20` (7.x) to `>=22.12`; Node.js 20 reached end of life in April 2026. The CommonJS build (`dist/cjs/`) is gone. The public API is unchanged.

Why: 7.x shipped both an ESM and a CommonJS build, and one process could load both (for example, the app's own code through `require()` and a dependency through `import`). Each copy had its own classes and symbols, so `instanceof WorkflowError` and `@Catch(WorkflowError)` missed errors thrown by the other copy, and `@duraflows/nestjs` DI tokens and `@WorkflowCommand` discovery metadata did not match across copies. With one ESM build, `require()` and `import()` return the same module.

**ESM apps:** nothing to change.

**CommonJS apps:** nothing to change on Node.js 22.12 or later. `require("@duraflows/core")`, or TypeScript `import` compiled to `require()`, loads the ESM build through `require(esm)`. Node.js 22.12.0 prints an `ExperimentalWarning` on the first such load; 22.13 and later do not. Older Node.js versions fail with `ERR_REQUIRE_ESM`. This applies on NestJS 11 as well as NestJS 12.

### TypeScript settings

These results were checked with TypeScript 5.9 against the packed 8.0 packages:

| `tsconfig.json` (CommonJS output)                             | Result                                                                                                                                                                                                            |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"module": "commonjs"`, `"moduleResolution": "node"`          | Works. This is the NestJS CLI default. Types resolve through the packages' top-level `types` field. As in 7.x, this resolution ignores `exports` and cannot see the `@duraflows/core/testing` subpath.            |
| `"module": "nodenext"` (TypeScript 5.8+) or `"node20"` (5.9+) | Works. TypeScript allows `require()` of an ES module under these settings.                                                                                                                                        |
| `"module": "node16"` or `"node18"`                            | Fails with `TS1479` ("the referenced file is an ECMAScript module and cannot be imported with 'require'"). Switch to `"nodenext"` or `"node20"`. TypeScript before 5.8 reports the same error under `"nodenext"`. |

ESM projects (`"type": "module"`, or `"moduleResolution": "bundler"`) need no change.

### Test runner: Vitest recommended

Vitest loads ES modules natively, so it runs `@duraflows/*` 8.0 with no module-format workarounds, on any supported Node.js version. It is the recommended test runner for apps on 8.0, and what duraflows itself is tested with. `@duraflows/core/testing` declares `vitest` `^4.0.0 || ^5.0.0` as an optional peer.

NestJS resolves constructor dependencies from emitted decorator metadata. These results were checked with a NestJS 12 app whose command receives a service by constructor type, against the packed 8.0 packages:

| Vitest                          | Decorator metadata                                                                                    |
| ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 5.x, or 4.1+ (Vite 8)           | Emitted with the default configuration. No change needed.                                             |
| 4.0 (Vite 7, esbuild transform) | Not emitted: dependencies injected by type arrive as `undefined`. Add `unplugin-swc` (example below). |

```ts
// vitest.config.ts — only needed on Vite 7 (Vitest 4.0)
import { defineConfig } from "vitest/config";
import swc from "unplugin-swc";

export default defineConfig({
  plugins: [swc.vite()],
});
```

Install it with `npm install -D unplugin-swc @swc/core`.

### Jest

If you stay on Jest, it needs one of the changes below.

Jest runs CommonJS test files in its own module loader, not Node's, so `require(esm)` does not work there by default. With the default NestJS Jest setup (`ts-jest`, CommonJS), importing any `@duraflows/*` package fails with `Must use import to load ES Module`. Pick one of these fixes (checked with Jest 30.5 and ts-jest 29.4: the flag on NestJS 11 and 12, the transform on NestJS 11):

- **Node.js 24.9 or later:** run Jest with `NODE_OPTIONS=--experimental-vm-modules`. Jest then loads ES modules through its native `require(esm)` support. The flag is required, and this does not work on Node.js 22.
- **Any supported Node.js version:** have ts-jest compile the duraflows ESM files to CommonJS. Add `"allowJs": true` to the tsconfig that ts-jest uses, and let Jest transform `@duraflows/*` inside `node_modules`:

  ```json
  {
    "transform": { "^.+\\.(t|j)s$": "ts-jest" },
    "transformIgnorePatterns": ["/node_modules/(?!(\\.pnpm/)?@duraflows[/+])"]
  }
  ```

  The pattern works with both npm and pnpm `node_modules` layouts. NestJS 12's own packages are ESM-only too, so a NestJS 12 app also needs the first option or the NestJS migration guide's Jest setup.
