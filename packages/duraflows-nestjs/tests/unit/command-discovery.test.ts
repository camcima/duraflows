import 'reflect-metadata';
import { describe, it, expect } from 'vitest';
import type { DiscoveryService } from '@nestjs/core';
import {
  discoverDecoratedCommands,
  mergeCommandRegistrations,
} from '../../src/providers/command-discovery.js';
import { WorkflowError } from '@duraflows/core';

class CommandA {
  async execute() {
    return { ok: true };
  }
}

class CommandB {
  async execute() {
    return { ok: true };
  }
}

class CommandC {
  async execute() {
    return { ok: true };
  }
}

// ---------------------------------------------------------------------------
// discoverDecoratedCommands
// ---------------------------------------------------------------------------

interface MockWrapper {
  metadata: unknown;
  metatype: unknown;
  /** Defaults to `metatype`, as for a plain `providers: [Cls]` entry. */
  token?: unknown;
  isAlias?: boolean;
}

function createMockDiscoveryService(providers: MockWrapper[]): DiscoveryService {
  const wrappers = providers.map((p) => ({
    metatype: p.metatype,
    token: 'token' in p ? p.token : p.metatype,
    isAlias: p.isAlias ?? false,
    metadata: p.metadata,
  }));
  return {
    getProviders: () => wrappers,
    getMetadataByDecorator: (_decorator: unknown, wrapper: { metadata: unknown }) =>
      wrapper.metadata,
  } as unknown as DiscoveryService;
}

describe('discoverDecoratedCommands', () => {
  it('returns registrations for providers with string metadata', () => {
    const result = discoverDecoratedCommands(
      createMockDiscoveryService([
        { metadata: 'cmd-a', metatype: CommandA },
        { metadata: 'cmd-b', metatype: CommandB },
      ]),
    );

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ name: 'cmd-a', token: CommandA });
    expect(result[1]).toEqual({ name: 'cmd-b', token: CommandB });
  });

  it('registers a custom-token provider under its DI token, not its class', () => {
    // { provide: "SHIP_CMD", useClass: CommandA }: ModuleRef.get(CommandA)
    // would throw UnknownElementException, so the token must be kept.
    const result = discoverDecoratedCommands(
      createMockDiscoveryService([{ metadata: 'ship', metatype: CommandA, token: 'SHIP_CMD' }]),
    );

    expect(result).toEqual([{ name: 'ship', token: 'SHIP_CMD' }]);
  });

  it('registers a symbol-token provider under its symbol', () => {
    const SHIP = Symbol('SHIP');
    const result = discoverDecoratedCommands(
      createMockDiscoveryService([{ metadata: 'ship', metatype: CommandA, token: SHIP }]),
    );

    expect(result).toEqual([{ name: 'ship', token: SHIP }]);
  });

  it('registers a provider without a class metatype (useValue) under its token', () => {
    const result = discoverDecoratedCommands(
      createMockDiscoveryService([{ metadata: 'cmd-a', metatype: null, token: 'CMD_A_VALUE' }]),
    );

    expect(result).toEqual([{ name: 'cmd-a', token: 'CMD_A_VALUE' }]);
  });

  it('skips useExisting aliases so one instance is not registered twice', () => {
    const result = discoverDecoratedCommands(
      createMockDiscoveryService([
        { metadata: 'ship', metatype: CommandA },
        {
          metadata: 'ship',
          metatype: (instance: unknown) => instance,
          token: 'SHIP_ALIAS',
          isAlias: true,
        },
      ]),
    );

    expect(result).toEqual([{ name: 'ship', token: CommandA }]);
  });

  it('handles array metadata by extracting first element', () => {
    const result = discoverDecoratedCommands(
      createMockDiscoveryService([{ metadata: ['array-cmd'], metatype: CommandA }]),
    );

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('array-cmd');
  });

  it('skips providers with non-string metadata', () => {
    const result = discoverDecoratedCommands(
      createMockDiscoveryService([
        { metadata: undefined, metatype: CommandA },
        { metadata: 42, metatype: CommandB },
      ]),
    );

    expect(result).toHaveLength(0);
  });

  it('returns empty array when no providers match', () => {
    const result = discoverDecoratedCommands(createMockDiscoveryService([]));

    expect(result).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// mergeCommandRegistrations
// ---------------------------------------------------------------------------

describe('mergeCommandRegistrations', () => {
  it('merges explicit and discovered with no overlap', () => {
    const explicit = [{ name: 'cmdA', useClass: CommandA }];
    const discovered = [{ name: 'cmdB', token: CommandB }];

    const merged = mergeCommandRegistrations(explicit, discovered);

    expect(merged).toHaveLength(2);
    expect(merged[0].name).toBe('cmdA');
    expect(merged[1].name).toBe('cmdB');
  });

  it('returns explicit only when discovered is empty', () => {
    const explicit = [{ name: 'cmdA', useClass: CommandA }];
    const merged = mergeCommandRegistrations(explicit, []);
    expect(merged).toEqual(explicit);
  });

  it('returns discovered only when explicit is empty', () => {
    const discovered = [{ name: 'cmdB', token: CommandB }];
    const merged = mergeCommandRegistrations([], discovered);
    expect(merged).toEqual(discovered);
  });

  it('returns empty when both are empty', () => {
    const merged = mergeCommandRegistrations([], []);
    expect(merged).toEqual([]);
  });

  it('throws WorkflowError on name conflict', () => {
    const explicit = [{ name: 'cmd', useClass: CommandA }];
    const discovered = [{ name: 'cmd', token: 'CMD_B' }];

    expect(() => mergeCommandRegistrations(explicit, discovered)).toThrow(WorkflowError);
    expect(() => mergeCommandRegistrations(explicit, discovered)).toThrow(
      'registered both explicitly',
    );
  });

  it('preserves order: explicit first, then discovered', () => {
    const explicit = [{ name: 'b', useClass: CommandB }];
    const discovered = [
      { name: 'a', token: CommandA },
      { name: 'c', token: CommandC },
    ];

    const merged = mergeCommandRegistrations(explicit, discovered);
    expect(merged.map((r) => r.name)).toEqual(['b', 'a', 'c']);
  });
});
