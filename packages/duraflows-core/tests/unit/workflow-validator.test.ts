import { describe, it, expect } from 'vitest';
import { MAX_TIMEOUT_MS, WorkflowValidator } from '../../src/validation/workflow-validator.js';
import type { WorkflowDefinition } from '../../src/types/definition.js';

function validDefinition(): WorkflowDefinition {
  return {
    name: 'order-workflow',
    initialState: 'pending',
    states: {
      pending: {
        events: {
          approve: { targetState: 'approved' },
        },
      },
      approved: {},
    },
  };
}

describe('WorkflowValidator', () => {
  const validator = new WorkflowValidator();

  it('validates transaction mode on event and entry command references without a command registry', () => {
    const def = validDefinition();
    def.states.pending.events!.approve.commands = [
      { name: 'work', transactional: 'yes' as unknown as boolean },
    ];
    def.states.approved.onEnter = {
      commands: [{ name: 'work', transactional: 1 as unknown as boolean }],
    };
    expect(validator.validate(def).errors.map((e) => e.path)).toEqual([
      'states.pending.events.approve.commands[0].transactional',
      'states.approved.onEnter.commands[0].transactional',
    ]);
    def.states.pending.events!.approve.commands[0].transactional = true;
    def.states.approved.onEnter.commands![0].transactional = false;
    expect(validator.validate(def).valid).toBe(true);
  });

  it.each([
    ['an empty string', '', 'Guard reference must be an object'],
    ['false', false, 'Guard reference must be an object'],
    ['a name instead of a reference', 'isAdmin', 'Guard reference must be an object'],
    ['a reference without a name', {}, 'Guard reference must have a non-empty string name'],
    ['a blank name', { name: ' ' }, 'Guard reference must have a non-empty string name'],
  ])('rejects %s as a guard, which would leave the event unguarded', (_label, guard, message) => {
    const def = validDefinition();
    def.states.pending.events!.approve.guard = guard as never;
    expect(validator.validate(def).errors).toEqual([
      { path: 'states.pending.events.approve.guard', message },
    ]);
  });

  it.each([undefined, null])('accepts a guard of %s as no guard', (guard) => {
    const def = validDefinition();
    def.states.pending.events!.approve.guard = guard as never;
    expect(validator.validate(def).valid).toBe(true);
  });

  it('rejects a command reference without a name', () => {
    const def = validDefinition();
    def.states.pending.events!.approve.commands = [{ nme: 'work' } as never];
    expect(validator.validate(def).errors).toEqual([
      {
        path: 'states.pending.events.approve.commands[0]',
        message: 'Command reference must have a non-empty string name',
      },
    ]);
  });

  it('warns about properties the library does not know, at every level', () => {
    const extra = { gaurd: { name: 'isAdmin' } };
    const def = {
      ...extra,
      name: 'typos',
      initialState: 'a',
      states: {
        a: {
          ...extra,
          metadata: extra,
          context: extra,
          onEnter: { ...extra, commands: [{ ...extra, name: 'work' }] },
          events: {
            go: {
              ...extra,
              targetState: 'a',
              guard: { ...extra, name: 'isAdmin' },
              commands: [{ ...extra, name: 'work' }],
              timeout: { ...extra, afterHours: 1 },
            },
          },
        },
      },
    } as WorkflowDefinition;
    const result = validator.validate(def);
    expect(result.valid).toBe(true);
    expect(result.warnings!.every((w) => w.code === 'unknown-property')).toBe(true);
    expect(result.warnings!.map((w) => w.path).sort()).toEqual([
      'gaurd',
      'states.a.events.go.commands[0].gaurd',
      'states.a.events.go.gaurd',
      'states.a.events.go.guard.gaurd',
      'states.a.events.go.timeout.gaurd',
      'states.a.gaurd',
      'states.a.onEnter.commands[0].gaurd',
      'states.a.onEnter.gaurd',
    ]);
    expect(result.warnings![0].message).toBe('Unknown property "gaurd" is ignored');
  });

  it('returns valid:true for a valid definition with states and events', () => {
    const result = validator.validate(validDefinition());

    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('returns an error when name is empty', () => {
    const def = validDefinition();
    def.name = '';

    const result = validator.validate(def);

    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({ path: 'name', message: expect.stringContaining('non-empty') }),
    );
  });

  it('returns an error when initial state does not exist in states', () => {
    const def = validDefinition();
    def.initialState = 'nonexistent';

    const result = validator.validate(def);

    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        path: 'initialState',
        message: expect.stringContaining('nonexistent'),
      }),
    );
  });

  it('returns an error when the initial state is an inherited Object.prototype name', () => {
    const def = validDefinition();
    def.initialState = 'constructor';

    const result = validator.validate(def);

    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(expect.objectContaining({ path: 'initialState' }));
  });

  it.each([
    [
      'event targetState',
      { events: { go: { targetState: 'toString' } } },
      'states.start.events.go.targetState',
    ],
    [
      'event errorState',
      { events: { go: { targetState: 'end', errorState: 'valueOf', commands: [{ name: 'c' }] } } },
      'states.start.events.go.errorState',
    ],
    [
      'onEnter targetState',
      { onEnter: { targetState: 'toString' } },
      'states.start.onEnter.targetState',
    ],
    [
      'onEnter errorState',
      { onEnter: { errorState: 'hasOwnProperty', commands: [{ name: 'c' }] } },
      'states.start.onEnter.errorState',
    ],
  ])(
    'returns an error when an %s names an inherited Object.prototype property',
    (_label, start, path) => {
      const def: WorkflowDefinition = {
        name: 'inherited-state-names',
        initialState: 'start',
        states: { start, end: {} },
      };

      const result = validator.validate(def);

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(expect.objectContaining({ path }));
    },
  );

  it('returns an error when no states are defined', () => {
    const def: WorkflowDefinition = {
      name: 'empty-workflow',
      initialState: 'start',
      states: {},
    };

    const result = validator.validate(def);

    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({ path: 'states', message: expect.stringContaining('at least one') }),
    );
  });

  it('returns an error when targetState references a non-existent state', () => {
    const def = validDefinition();
    def.states['pending'].events!['approve'].targetState = 'ghost';

    const result = validator.validate(def);

    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        path: 'states.pending.events.approve.targetState',
        message: expect.stringContaining('ghost'),
      }),
    );
  });

  it('returns an error when errorState references a non-existent state', () => {
    const def = validDefinition();
    def.states['pending'].events!['approve'].errorState = 'nowhere';

    const result = validator.validate(def);

    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        path: 'states.pending.events.approve.errorState',
        message: expect.stringContaining('nowhere'),
      }),
    );
  });

  it('accepts an event with only commands (no state change on success)', () => {
    const definition: WorkflowDefinition = {
      name: 'command-only-event',
      initialState: 'ready',
      states: {
        ready: {
          events: {
            ping: {
              commands: [{ name: 'emitPing' }],
            },
          },
        },
      },
    };

    const result = validator.validate(definition, { knownCommandNames: new Set(['emitPing']) });
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('accepts an event with only errorState (failure-only transition)', () => {
    const definition: WorkflowDefinition = {
      name: 'error-only-event',
      initialState: 'ready',
      states: {
        ready: {
          events: {
            process: {
              errorState: 'failed',
              commands: [{ name: 'risky' }],
            },
          },
        },
        failed: {},
      },
    };

    const result = validator.validate(definition, { knownCommandNames: new Set(['risky']) });
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('rejects a completely empty event (no targetState, no errorState, no commands)', () => {
    const definition: WorkflowDefinition = {
      name: 'empty-event',
      initialState: 'ready',
      states: {
        ready: {
          events: {
            noop: {},
          },
        },
      },
    };

    const result = validator.validate(definition);
    expect(result.valid).toBe(false);
    expect(
      result.errors.some((e) => e.message.includes('targetState, errorState, or commands')),
    ).toBe(true);
  });

  it('returns an error when a state has multiple events with timeouts', () => {
    const def: WorkflowDefinition = {
      name: 'order-workflow',
      initialState: 'pending',
      states: {
        pending: {
          events: {
            timeout1: { targetState: 'expired', timeout: { afterMinutes: 30 } },
            timeout2: { targetState: 'expired', timeout: { afterHours: 1 } },
          },
        },
        expired: {},
      },
    };

    const result = validator.validate(def);

    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        path: 'states.pending',
        message: expect.stringContaining('one event per state'),
      }),
    );
  });

  it('returns an error when a timeout has non-positive values', () => {
    const def: WorkflowDefinition = {
      name: 'order-workflow',
      initialState: 'pending',
      states: {
        pending: {
          events: {
            expire: { targetState: 'expired', timeout: { afterMinutes: 0 } },
          },
        },
        expired: {},
      },
    };

    const result = validator.validate(def);

    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        path: 'states.pending.events.expire.timeout.afterMinutes',
        message: expect.stringContaining('positive'),
      }),
    );
  });

  it('returns an error when a timeout has no duration fields', () => {
    const def: WorkflowDefinition = {
      name: 'order-workflow',
      initialState: 'pending',
      states: {
        pending: {
          events: {
            expire: { targetState: 'expired', timeout: {} },
          },
        },
        expired: {},
      },
    };

    const result = validator.validate(def);

    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        path: 'states.pending.events.expire.timeout',
        message: expect.stringContaining('at least one duration'),
      }),
    );
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'rejects non-finite timeout value %s',
    (value) => {
      const definition: WorkflowDefinition = {
        name: 'timeout-validation-wf',
        initialState: 'waiting',
        states: {
          waiting: {
            events: {
              expire: { targetState: 'expired', timeout: { afterMinutes: value } },
            },
          },
          expired: {},
        },
      };

      const result = validator.validate(definition);

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({
          path: expect.stringContaining('afterMinutes'),
          message: expect.stringContaining('positive finite number'),
        }),
      );
    },
  );

  describe('timeout duration limit', () => {
    function withTimeout(timeout: Record<string, number>): WorkflowDefinition {
      return {
        name: 'timeout-limit-wf',
        initialState: 'waiting',
        states: {
          waiting: { events: { expire: { targetState: 'expired', timeout } } },
          expired: {},
        },
      };
    }

    it.each([
      ['afterDays: 1e11', { afterDays: 1e11 }],
      ['afterMinutes above the limit', { afterMinutes: 1e15 / 60_000 + 1 }],
      [
        'fields that only exceed the limit together',
        { afterDays: 1e15 / 86_400_000, afterMinutes: 1 },
      ],
    ])('rejects a total duration above MAX_TIMEOUT_MS: %s', (_label, timeout) => {
      const result = validator.validate(withTimeout(timeout));

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual({
        path: 'states.waiting.events.expire.timeout',
        message: `Timeout duration must not exceed ${MAX_TIMEOUT_MS} ms (about 31,700 years)`,
      });
    });

    it('accepts a total duration exactly at the limit, and fractional values', () => {
      expect(validator.validate(withTimeout({ afterDays: 1e15 / 86_400_000 })).valid).toBe(true);
      expect(validator.validate(withTimeout({ afterHours: 0.5, afterDays: 1.25 })).valid).toBe(
        true,
      );
    });

    it('exports the limit as 1e15 ms', () => {
      expect(MAX_TIMEOUT_MS).toBe(1e15);
    });
  });

  describe('malformed definitions', () => {
    function malformed(overrides: Record<string, unknown>): WorkflowDefinition {
      return {
        name: 'malformed-wf',
        initialState: 'a',
        ...overrides,
      } as unknown as WorkflowDefinition;
    }

    it.each([
      ['a non-object definition', null, '', 'Workflow definition must be an object'],
      ['missing states', malformed({}), 'states', 'states must be an object'],
      ['null states', malformed({ states: null }), 'states', 'states must be an object'],
      ['array states', malformed({ states: [{}] }), 'states', 'states must be an object'],
      ['a string states', malformed({ states: 'a' }), 'states', 'states must be an object'],
      [
        'a null state',
        malformed({ states: { a: null } }),
        'states.a',
        'State definition must be an object',
      ],
      [
        'a number state',
        malformed({ states: { a: 5 } }),
        'states.a',
        'State definition must be an object',
      ],
      [
        'a non-object events map',
        malformed({ states: { a: { events: 5 } } }),
        'states.a.events',
        'events must be an object',
      ],
      [
        'a null event',
        malformed({ states: { a: { events: { go: null } } } }),
        'states.a.events.go',
        'Event definition must be an object',
      ],
      [
        'a string event',
        malformed({ states: { a: { events: { go: 'b' } } } }),
        'states.a.events.go',
        'Event definition must be an object',
      ],
      [
        'a non-object onEnter',
        malformed({ states: { a: { onEnter: 'b' } } }),
        'states.a.onEnter',
        'onEnter must be an object',
      ],
      [
        'a non-array event commands list',
        malformed({ states: { a: { events: { go: { commands: { name: 'c' } } } } } }),
        'states.a.events.go.commands',
        'commands must be an array',
      ],
      [
        'a null event command reference',
        malformed({ states: { a: { events: { go: { commands: [null] } } } } }),
        'states.a.events.go.commands[0]',
        'Command reference must be an object',
      ],
      [
        'a null onEnter command reference',
        malformed({ states: { a: { onEnter: { commands: [null] } } } }),
        'states.a.onEnter.commands[0]',
        'Command reference must be an object',
      ],
      [
        'a non-object timeout',
        malformed({ states: { a: { events: { go: { targetState: 'a', timeout: 5 } } } } }),
        'states.a.events.go.timeout',
        'Timeout must be an object',
      ],
      [
        'a numeric name',
        malformed({ name: 42, states: { a: {} } }),
        'name',
        'Workflow name must be a non-empty string',
      ],
      [
        'a missing name',
        malformed({ name: undefined, states: { a: {} } }),
        'name',
        'Workflow name must be a non-empty string',
      ],
    ])(
      'reports %s as a validation error instead of throwing',
      (_label, definition, path, message) => {
        const result = validator.validate(definition as WorkflowDefinition);

        expect(result.valid).toBe(false);
        expect(result.errors).toContainEqual({ path, message });
      },
    );

    it('validates the remaining states and reachability around a malformed state', () => {
      const result = validator.validate(
        malformed({
          states: {
            a: { events: { go: { targetState: 'b' }, bad: null } },
            b: null,
            c: { onEnter: { targetState: 'a' } },
          },
        }),
      );

      expect(result.errors).toEqual([
        { path: 'states.a.events.bad', message: 'Event definition must be an object' },
        { path: 'states.b', message: 'State definition must be an object' },
      ]);
      expect(result.warnings).toEqual([
        { path: 'states.c', message: 'State "c" is unreachable from initial state "a"' },
      ]);
    });

    it('tolerates malformed onEnter and events while checking onEnter cycles', () => {
      const result = validator.validate(
        malformed({
          states: {
            a: { onEnter: { targetState: 'b' } },
            b: { onEnter: null, events: { x: null } },
          },
        }),
      );

      expect(result.errors).toEqual([
        { path: 'states.b.events.x', message: 'Event definition must be an object' },
      ]);
    });
  });

  it('returns an error when a command name is not in knownCommandNames', () => {
    const def: WorkflowDefinition = {
      name: 'order-workflow',
      initialState: 'pending',
      states: {
        pending: {
          events: {
            approve: {
              targetState: 'approved',
              commands: [{ name: 'SendEmail' }, { name: 'UnknownCmd' }],
            },
          },
        },
        approved: {},
      },
    };

    const result = validator.validate(def, {
      knownCommandNames: new Set(['SendEmail']),
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toEqual(
      expect.objectContaining({
        path: 'states.pending.events.approve.commands[1]',
        message: expect.stringContaining('UnknownCmd'),
      }),
    );
  });

  it('passes validation when all command names are in knownCommandNames', () => {
    const def: WorkflowDefinition = {
      name: 'order-workflow',
      initialState: 'pending',
      states: {
        pending: {
          events: {
            approve: {
              targetState: 'approved',
              commands: [{ name: 'SendEmail' }, { name: 'NotifySlack' }],
            },
          },
        },
        approved: {},
      },
    };

    const result = validator.validate(def, {
      knownCommandNames: new Set(['SendEmail', 'NotifySlack']),
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('does not validate command names when knownCommandNames is not provided', () => {
    const def: WorkflowDefinition = {
      name: 'order-workflow',
      initialState: 'pending',
      states: {
        pending: {
          events: {
            approve: {
              targetState: 'approved',
              commands: [{ name: 'AnythingGoes' }],
            },
          },
        },
        approved: {},
      },
    };

    const result = validator.validate(def);

    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  // --- onEnter validation ---

  it('passes validation for a valid onEnter with targetState', () => {
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: 'a',
      states: {
        a: {
          onEnter: { targetState: 'b', commands: [{ name: 'cmd1' }] },
        },
        b: {},
      },
    };

    const result = validator.validate(def, {
      knownCommandNames: new Set(['cmd1']),
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('returns an error when onEnter.targetState references a non-existent state', () => {
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: 'a',
      states: {
        a: {
          onEnter: { targetState: 'ghost' },
        },
      },
    };

    const result = validator.validate(def);

    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        path: 'states.a.onEnter.targetState',
        message: expect.stringContaining('ghost'),
      }),
    );
  });

  it('returns an error when onEnter.errorState references a non-existent state', () => {
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: 'a',
      states: {
        a: {
          onEnter: { targetState: 'b', errorState: 'nowhere' },
        },
        b: {},
      },
    };

    const result = validator.validate(def);

    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        path: 'states.a.onEnter.errorState',
        message: expect.stringContaining('nowhere'),
      }),
    );
  });

  it('returns an error when onEnter command name is not in knownCommandNames', () => {
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: 'a',
      states: {
        a: {
          onEnter: { commands: [{ name: 'known' }, { name: 'unknown' }] },
        },
        b: {},
      },
    };

    const result = validator.validate(def, {
      knownCommandNames: new Set(['known']),
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toEqual(
      expect.objectContaining({
        path: 'states.a.onEnter.commands[1]',
        message: expect.stringContaining('unknown'),
      }),
    );
  });

  it('detects a direct onEnter cycle (A -> A)', () => {
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: 'a',
      states: {
        a: {
          onEnter: { targetState: 'a' },
        },
      },
    };

    const result = validator.validate(def);

    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        path: 'states',
        message: expect.stringContaining('Cycle'),
      }),
    );
  });

  it('detects an indirect onEnter cycle (A -> B -> A)', () => {
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: 'a',
      states: {
        a: {
          onEnter: { targetState: 'b' },
        },
        b: {
          onEnter: { targetState: 'a' },
        },
      },
    };

    const result = validator.validate(def);

    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        path: 'states',
        message: expect.stringContaining('Cycle'),
      }),
    );
  });

  it('detects a cycle through errorState', () => {
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: 'a',
      states: {
        a: {
          onEnter: { targetState: 'b', errorState: 'c' },
        },
        b: {},
        c: {
          onEnter: { targetState: 'a' },
        },
      },
    };

    const result = validator.validate(def);

    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        path: 'states',
        message: expect.stringContaining('Cycle'),
      }),
    );
  });

  it('passes validation for an acyclic onEnter chain', () => {
    const def: WorkflowDefinition = {
      name: 'wf',
      initialState: 'a',
      states: {
        a: {
          onEnter: { targetState: 'b' },
        },
        b: {
          onEnter: { targetState: 'c' },
        },
        c: {},
      },
    };

    const result = validator.validate(def);

    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('flags an event whose guard ref is not in knownGuardNames', () => {
    const validator = new WorkflowValidator();
    const definition: WorkflowDefinition = {
      name: 'guarded-wf',
      initialState: 'draft',
      states: {
        draft: {
          events: {
            submit: {
              guard: { name: 'missingGuard' },
              targetState: 'submitted',
            },
          },
        },
        submitted: {},
      },
    };

    const result = validator.validate(definition, {
      knownCommandNames: new Set(),
      knownGuardNames: new Set(),
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
      {
        path: 'states.draft.events.submit.guard',
        message: 'Guard "missingGuard" is not registered',
      },
    ]);
  });

  it('accepts a guard ref that resolves in knownGuardNames', () => {
    const validator = new WorkflowValidator();
    const definition: WorkflowDefinition = {
      name: 'guarded-wf',
      initialState: 'draft',
      states: {
        draft: {
          events: {
            submit: {
              guard: { name: 'isVerified' },
              targetState: 'submitted',
            },
          },
        },
        submitted: {},
      },
    };

    const result = validator.validate(definition, {
      knownCommandNames: new Set(),
      knownGuardNames: new Set(['isVerified']),
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('does not validate guard refs when knownGuardNames is not provided', () => {
    // Mirrors how command-ref validation works: only enforced when the option is supplied.
    const validator = new WorkflowValidator();
    const definition: WorkflowDefinition = {
      name: 'guarded-wf',
      initialState: 'draft',
      states: {
        draft: {
          events: {
            submit: {
              guard: { name: 'anyGuard' },
              targetState: 'submitted',
            },
          },
        },
        submitted: {},
      },
    };

    const result = validator.validate(definition, {});

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  // --- unreachable state detection ---

  describe('unreachable state detection', () => {
    it('warns about states unreachable from the initial state', () => {
      const result = new WorkflowValidator().validate({
        name: 'wf',
        initialState: 'a',
        states: {
          a: { events: { go: { targetState: 'b' } } },
          b: {},
          orphan: {},
        },
      });
      expect(result.valid).toBe(true); // warnings do not fail validation
      expect(result.warnings).toEqual([
        {
          path: 'states.orphan',
          message: 'State "orphan" is unreachable from initial state "a"',
        },
      ]);
    });

    it('treats onEnter targets and errorStates as reachable', () => {
      const result = new WorkflowValidator().validate({
        name: 'wf',
        initialState: 'a',
        states: {
          a: { onEnter: { commands: [{ name: 'x' }], targetState: 'b', errorState: 'c' } },
          b: {},
          c: {},
        },
      });
      expect(result.warnings).toEqual([]);
    });
  });

  it('rejects event names starting with "$" as reserved', () => {
    const result = new WorkflowValidator().validate({
      name: 'wf',
      initialState: 'a',
      states: { a: { events: { $migrated: { targetState: 'b' } } }, b: {} },
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual({
      path: 'states.a.events.$migrated',
      message: 'Event names starting with "$" are reserved',
    });
  });

  it('accepts a "$" that is not the first character of an event name', () => {
    const result = new WorkflowValidator().validate({
      name: 'wf',
      initialState: 'a',
      states: { a: { events: { pay$: { targetState: 'b' } } }, b: {} },
    });
    expect(result.valid).toBe(true);
  });
});
