import type { DiscoveryService } from '@nestjs/core';
import { WorkflowError } from '@duraflows/core';
import type {
  WorkflowCommandRegistration,
  WorkflowCommandTokenRegistration,
} from './nest-command-registry.js';
import {
  InternalWorkflowCommandDecorator,
  WORKFLOW_COMMAND_METADATA_KEY,
} from '../decorators/workflow-command.decorator.js';

/**
 * Finds `@WorkflowCommand`-decorated providers and binds each command name to
 * the provider's DI token, which `NestCommandRegistry` later hands to
 * `ModuleRef.get()`. Binding the class instead only works when the class is
 * its own token: `{ provide: "SHIP_CMD", useClass: ShipCommand }` would pass
 * boot validation and then fail the first time a transition ran the command.
 */
export function discoverDecoratedCommands(
  discoveryService: DiscoveryService,
): WorkflowCommandTokenRegistration[] {
  const providers = discoveryService.getProviders({
    metadataKey: WORKFLOW_COMMAND_METADATA_KEY,
  });

  const registrations: WorkflowCommandTokenRegistration[] = [];

  for (const wrapper of providers) {
    // A `useExisting` alias resolves to another provider's instance, and that
    // provider is discovered in its own right. Counting the alias too would
    // register the same command name twice for one instance. Nest 12 already
    // leaves aliases out of this list; the check keeps it that way regardless.
    if (wrapper.isAlias) continue;

    const metadata = discoveryService.getMetadataByDecorator(
      InternalWorkflowCommandDecorator,
      wrapper,
    );

    // metadata is the string value passed to @WorkflowCommand("name"),
    // or undefined if not set
    const name: unknown = Array.isArray(metadata) ? metadata[0] : metadata;
    if (typeof name !== 'string') continue;

    registrations.push({ name, token: wrapper.token });
  }

  return registrations;
}

export function mergeCommandRegistrations(
  explicit: WorkflowCommandRegistration[],
  discovered: WorkflowCommandTokenRegistration[],
): Array<WorkflowCommandRegistration | WorkflowCommandTokenRegistration> {
  const explicitNames = new Set(explicit.map((r) => r.name));

  for (const reg of discovered) {
    if (explicitNames.has(reg.name)) {
      throw new WorkflowError(
        `Command "${reg.name}" is registered both explicitly in module options and via @WorkflowCommand decorator. Remove one registration to resolve the conflict.`,
      );
    }
  }

  return [...explicit, ...discovered];
}
