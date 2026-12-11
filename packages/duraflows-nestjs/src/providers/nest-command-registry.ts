import type { ModuleRef } from '@nestjs/core';
import type { InjectionToken, Type } from '@nestjs/common';
import type { WorkflowCommandRegistry, WorkflowCommand } from '@duraflows/core';
import { WorkflowError } from '@duraflows/core';

export interface WorkflowCommandRegistration {
  name: string;
  useClass: Type<WorkflowCommand>;
}

/**
 * Binds a command name to an existing provider by its DI token. This is what
 * `@WorkflowCommand` discovery produces: the token is the class for a plain
 * `providers: [Cmd]` entry, but the custom token (e.g. `"SHIP_CMD"`) for
 * `{ provide: "SHIP_CMD", useClass: Cmd }`, which the class cannot resolve.
 */
export interface WorkflowCommandTokenRegistration {
  name: string;
  token: InjectionToken;
}

export class NestCommandRegistry implements WorkflowCommandRegistry {
  private readonly registrations = new Map<string, InjectionToken>();

  constructor(
    private readonly moduleRef: ModuleRef,
    registrations: ReadonlyArray<
      WorkflowCommandRegistration | WorkflowCommandTokenRegistration
    > = [],
  ) {
    for (const reg of registrations) {
      if (this.registrations.has(reg.name)) {
        throw new WorkflowError(`Command "${reg.name}" is already registered`);
      }
      // An explicit registration's class doubles as its provider token: the
      // module adds `useClass` to its providers as-is.
      this.registrations.set(reg.name, 'token' in reg ? reg.token : reg.useClass);
    }
  }

  get(name: string): WorkflowCommand {
    const token = this.registrations.get(name);
    if (token === undefined) {
      throw new WorkflowError(`Command "${name}" not found in registry`);
    }
    try {
      return this.moduleRef.get<WorkflowCommand>(token, { strict: false });
    } catch (error) {
      // `ModuleRef.get()` fails for many reasons — a missing provider, a
      // circular dependency, a throwing constructor — not only unsupported
      // scopes. Wrap every failure with a generic resolution message and only
      // add the singleton-scope hint when the underlying error is Nest's
      // scoped-provider rejection, so the guidance is never misleading. The
      // original error is attached as the cause either way.
      let message = `Command "${name}" could not be resolved from the NestJS container.`;
      if (isScopedProviderError(error)) {
        message +=
          ` Workflow command providers must be singleton-scoped (the default); ` +
          `REQUEST- and TRANSIENT-scoped providers are not supported.`;
      }
      throw new WorkflowError(message, error);
    }
  }

  has(name: string): boolean {
    return this.registrations.has(name);
  }

  getRegisteredNames(): Set<string> {
    return new Set(this.registrations.keys());
  }
}

/**
 * Nest throws `InvalidClassScopeException` (message: "... is marked as a scoped
 * provider ...") when `get()` is called on a REQUEST/TRANSIENT provider. That
 * class is not part of Nest's public API, so match on the constructor name with
 * a message-content fallback to survive version drift.
 */
function isScopedProviderError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return (
    error.constructor.name === 'InvalidClassScopeException' ||
    /scoped provider/i.test(error.message)
  );
}
