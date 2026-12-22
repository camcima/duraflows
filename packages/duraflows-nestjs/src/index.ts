// Module
export { WorkflowModule } from './workflow.module.js';
export type {
  WorkflowModuleOptions,
  WorkflowModuleAsyncOptions,
  WorkflowModuleFactoryConfig,
} from './workflow.module.js';

// Services
export { WorkflowService } from './services/workflow.service.js';
export { WorkflowTimeoutService } from './services/workflow-timeout.service.js';

// Providers
export {
  WORKFLOW_RUNTIME,
  WORKFLOW_INSTANCE_STORE,
  WORKFLOW_HISTORY_STORE,
  WORKFLOW_COMMAND_REGISTRY,
  WORKFLOW_GUARD_REGISTRY,
  WORKFLOW_DEFINITION_REGISTRY,
  WORKFLOW_TRANSACTION_RUNNER,
  WORKFLOW_CLOCK,
  WORKFLOW_DEFINITION_STORE,
  WORKFLOW_IDEMPOTENCY_STORE,
  WORKFLOW_EXECUTION_STORE,
} from './providers/injection-tokens.js';
export { NestCommandRegistry } from './providers/nest-command-registry.js';
export type { WorkflowCommandRegistration } from './providers/nest-command-registry.js';

// Decorators
export {
  WorkflowCommand,
  WORKFLOW_COMMAND_METADATA_KEY,
} from './decorators/workflow-command.decorator.js';

// Controllers
export { WorkflowInstanceController } from './controllers/workflow-instance.controller.js';
export { WorkflowEventController } from './controllers/workflow-event.controller.js';
export { WorkflowQueryController } from './controllers/workflow-query.controller.js';
export { WorkflowTimeoutController } from './controllers/workflow-timeout.controller.js';

// Filters
export { WorkflowExceptionFilter } from './filters/workflow-exception.filter.js';

// DTOs
export {
  TriggerEventDto,
  TriggerEventParamsDto,
  HistoryQueryDto,
  HistoryParamsDto,
  AvailableEventsParamsDto,
  TimeoutProcessQueryDto,
  CreateInstanceDto,
} from './controllers/dto/index.js';

// Re-export workflow-core public API for convenience
export type {
  WorkflowDefinition,
  WorkflowStateDefinition,
  WorkflowEventDefinition,
  WorkflowOnEnterDefinition,
  WorkflowCommandRef,
  WorkflowTimeoutDefinition,
  CommandResult,
  WorkflowExecutionContext,
  WorkflowInstance,
  WorkflowExecutionResult,
  AvailableWorkflowEvent,
  CreateWorkflowInstanceInput,
  TriggerWorkflowEventInput,
  ProcessExpiredWorkflowsInput,
  ProcessExpiredWorkflowsResult,
  FindParkedTimeoutsInput,
  WorkflowTimeoutRetry,
  WorkflowTimeoutRetryOptions,
  GetAvailableEventsInput,
  WorkflowInstanceStore,
  WorkflowHistoryStore,
  WorkflowHistoryRecord,
  WorkflowIdempotencyStore,
  WorkflowIdempotencyReservation,
  WorkflowIdempotencyRecord,
  DefinitionVersionSummary,
  MigrateInstancesInput,
  MigrateInstancesResult,
  WorkflowTransactionRunner,
  WorkflowClock,
  WorkflowPersistenceProvider,
  WorkflowDefinitionRegistry,
  WorkflowCommandRegistry,
  ValidationResult,
  ValidationError,
  CompiledWorkflow,
  OnEnterChainResult,
  OnEnterHopResult,
  WorkflowRuntimeClient,
} from '@duraflows/core';
export {
  WorkflowError,
  WorkflowDefinitionError,
  WorkflowNotFoundError,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  IdempotencyNotSupportedError,
  WorkflowInstanceNotFoundError,
  InvalidEventError,
  ConcurrentModificationError,
  IncompatibleDefinitionError,
  MigrationInterruptedError,
  CommandFailureError,
  OnEnterDepthExceededError,
  WorkflowValidator,
  WorkflowCompiler,
  CommandExecutor,
  EventExecutor,
  OnEnterExecutor,
  TimeoutResolver,
  WorkflowRuntime,
  WorkflowHandle,
  InMemoryDefinitionRegistry,
  InMemoryCommandRegistry,
  InMemoryGuardRegistry,
} from '@duraflows/core';
export type { WorkflowObserver, StateEnterEvent, ObserverErrorHandler } from '@duraflows/core';
export type { WorkflowGuard, WorkflowGuardRef, WorkflowGuardRegistry } from '@duraflows/core';

export { WorkflowExecutionController } from './controllers/workflow-execution.controller.js';
export type { DurableExecutionResponse } from './controllers/durable-execution.response.js';
export type {
  EnqueueWorkflowEventInput,
  DurableExecutionRef,
  DurableWorkflowExecution,
  WorkflowExecutionStore,
  WorkflowCommandCheckpoint,
  DurableExecutionOptions,
  ProcessPendingExecutionsInput,
  ProcessPendingExecutionsResult,
} from '@duraflows/core';
export {
  DurableExecutionNotSupportedError,
  DurableExecutionNotFoundError,
  DurableExecutionStateError,
  WorkflowInstanceBusyError,
  ExecutionLeaseLostError,
} from '@duraflows/core';
