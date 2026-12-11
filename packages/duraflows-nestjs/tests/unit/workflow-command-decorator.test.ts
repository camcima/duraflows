import 'reflect-metadata';
import { describe, it, expect } from 'vitest';
import { Injectable, Scope } from '@nestjs/common';
import {
  WorkflowCommand,
  WORKFLOW_COMMAND_METADATA_KEY,
} from '../../src/decorators/workflow-command.decorator.js';

// Nest's own metadata keys (SCOPE_OPTIONS_METADATA / INJECTABLE_WATERMARK in
// @nestjs/common/constants). Spelled out so the assertions do not depend on
// the implementation's import.
const SCOPE_OPTIONS_METADATA = 'scope:options';
const INJECTABLE_WATERMARK = '__injectable__';

describe('WorkflowCommand decorator', () => {
  it('applies @Injectable metadata to the target class', () => {
    class TestCmd {
      async execute() {
        return { ok: true };
      }
    }

    WorkflowCommand('test-cmd')(TestCmd);

    // NestJS @Injectable sets this metadata key (__injectable__)
    const isInjectable = Reflect.hasMetadata('__injectable__', TestCmd);
    expect(isInjectable).toBe(true);
  });

  it('stores the command name via the discovery decorator metadata', () => {
    class TestCmd {
      async execute() {
        return { ok: true };
      }
    }

    WorkflowCommand('my-command')(TestCmd);

    const metadata = Reflect.getMetadata(WORKFLOW_COMMAND_METADATA_KEY, TestCmd);
    expect(metadata).toBe('my-command');
  });

  it('decorated class can still be instantiated', () => {
    @WorkflowCommand('instantiable-cmd')
    class TestCmd {
      async execute() {
        return { ok: true };
      }
    }

    const instance = new TestCmd();
    expect(instance).toBeInstanceOf(TestCmd);
  });

  // Class decorators run bottom-up, so `@WorkflowCommand` written above
  // `@Injectable({ scope })` runs second. Re-applying `Injectable()` there used
  // to overwrite the scope with `undefined`, silently turning a scoped command
  // into a singleton instead of hitting the registry's singleton-scope error.
  it.each([Scope.TRANSIENT, Scope.REQUEST])(
    'keeps the scope options of an @Injectable() applied first (scope %s)',
    (scope) => {
      @WorkflowCommand('scoped-cmd')
      @Injectable({ scope })
      class ScopedCmd {
        async execute() {
          return { ok: true };
        }
      }

      expect(Reflect.getMetadata(SCOPE_OPTIONS_METADATA, ScopedCmd)).toEqual({ scope });
      expect(Reflect.getMetadata(WORKFLOW_COMMAND_METADATA_KEY, ScopedCmd)).toBe('scoped-cmd');
    },
  );

  it('keeps the scope options of an @Injectable() applied after it', () => {
    @Injectable({ scope: Scope.TRANSIENT })
    @WorkflowCommand('scoped-cmd')
    class ScopedCmd {
      async execute() {
        return { ok: true };
      }
    }

    expect(Reflect.getMetadata(SCOPE_OPTIONS_METADATA, ScopedCmd)).toEqual({
      scope: Scope.TRANSIENT,
    });
  });

  it('marks a subclass of an injectable class as injectable in its own right', () => {
    @Injectable({ scope: Scope.TRANSIENT })
    class BaseCmd {
      async execute() {
        return { ok: true };
      }
    }

    @WorkflowCommand('sub-cmd')
    class SubCmd extends BaseCmd {}

    // The watermark is inherited through the prototype chain, but only the
    // class's own metadata says whether it was decorated itself.
    expect(Reflect.hasOwnMetadata(INJECTABLE_WATERMARK, SubCmd)).toBe(true);
    expect(Reflect.getOwnMetadata(SCOPE_OPTIONS_METADATA, SubCmd)).toBeUndefined();
  });
});
