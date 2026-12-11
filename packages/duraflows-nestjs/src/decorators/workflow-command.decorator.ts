import { Injectable } from '@nestjs/common';
// Deep import with an explicit `.js`: NestJS 12 maps `./*.js` in its exports
// map, and NestJS 11 (CommonJS, no exports map) resolves the file directly.
import { INJECTABLE_WATERMARK } from '@nestjs/common/constants.js';
import { DiscoveryService } from '@nestjs/core';

const WorkflowCommandDecorator = DiscoveryService.createDecorator<string>();

export const WORKFLOW_COMMAND_METADATA_KEY = WorkflowCommandDecorator.KEY;

export function WorkflowCommand(name: string): ClassDecorator {
  // oxlint-disable-next-line typescript/no-unsafe-function-type -- mirrors ClassDecorator's Function target
  return (target: Function) => {
    // Class decorators apply bottom-up, so with `@WorkflowCommand` written
    // above `@Injectable({ scope })` the class is already injectable here.
    // Calling `Injectable()` again would overwrite its scope options with
    // `undefined`, silently turning a scoped command into a singleton. Own
    // metadata only: a subclass of an injectable class still gets its own.
    if (!Reflect.hasOwnMetadata(INJECTABLE_WATERMARK, target)) {
      Injectable()(target);
    }
    WorkflowCommandDecorator(name)(target);
  };
}

// Internal: used by discovery helper to extract metadata
export { WorkflowCommandDecorator as InternalWorkflowCommandDecorator };
