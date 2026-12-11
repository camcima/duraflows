import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  ParseUUIDPipe,
  NotFoundException,
  UseFilters,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { InvalidArgumentError } from '@duraflows/core';
import { WorkflowService } from '../services/workflow.service.js';
import { TriggerEventDto, TriggerEventParamsDto, TimeoutProcessQueryDto } from './dto/index.js';
import { WorkflowExceptionFilter } from '../filters/workflow-exception.filter.js';
import {
  toDurableExecutionResponse,
  type DurableExecutionResponse,
} from './durable-execution.response.js';

@Controller('workflows')
@UseFilters(WorkflowExceptionFilter)
@UsePipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }))
export class WorkflowExecutionController {
  constructor(private readonly service: WorkflowService) {}

  @Post(':workflowInstanceUuid/executions/:eventName')
  async enqueue(
    @Param() params: TriggerEventParamsDto,
    @Body() body: TriggerEventDto,
  ): Promise<DurableExecutionResponse> {
    if (body.idempotencyKey === undefined)
      throw new InvalidArgumentError('enqueueEvent requires idempotencyKey');
    return toDurableExecutionResponse(
      // oxlint-disable-next-line typescript/no-misused-spread -- request DTOs are plain data holders; only their own properties are wanted, the prototype is irrelevant
      await this.service.enqueueEvent({ ...body, ...params, idempotencyKey: body.idempotencyKey }),
    );
  }

  @Get('executions/:executionUuid')
  async get(
    @Param('executionUuid', new ParseUUIDPipe()) uuid: string,
  ): Promise<DurableExecutionResponse> {
    const execution = await this.service.getExecution(uuid);
    if (!execution) throw new NotFoundException('Durable execution not found');
    return toDurableExecutionResponse(execution);
  }

  @Post('executions/process')
  async process(@Query() query: TimeoutProcessQueryDto) {
    return this.service.processPendingExecutions({ limit: query.limit });
  }

  @Post('executions/:executionUuid/retry')
  async retry(
    @Param('executionUuid', new ParseUUIDPipe()) uuid: string,
  ): Promise<DurableExecutionResponse> {
    return toDurableExecutionResponse(await this.service.retryExecution(uuid));
  }

  @Post('executions/:executionUuid/cancel')
  async cancel(
    @Param('executionUuid', new ParseUUIDPipe()) uuid: string,
  ): Promise<DurableExecutionResponse> {
    return toDurableExecutionResponse(await this.service.cancelExecution(uuid));
  }
}
