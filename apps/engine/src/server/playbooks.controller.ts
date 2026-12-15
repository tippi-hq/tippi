import {
  Id,
  NewPlaybook,
  type Playbook,
  type PlaybookRun,
  SchedulePreview,
  type UpcomingRuns,
  UpdatePlaybook,
} from '@dotkin/protocol';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import type { Engine } from '../engine.js';
import { PlaybookError } from '../playbooks/playbook-store.js';
import { upcomingRuns } from '../queue/scheduler.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

const ListPlaybooks = z.object({ agentId: Id.optional() });
const ListRuns = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });
const PREVIEW_COUNT = 5;

/** Playbooks, their runs and schedule previews (PB-1..PB-5). */
@Controller('v1')
export class PlaybooksController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('playbooks')
  list(@Query() query: unknown): Promise<Playbook[]> {
    return this.engine.playbooks.store.list(this.engine.tenantId, parseInput(ListPlaybooks, query));
  }

  @Post('playbooks')
  create(@Body() body: unknown): Promise<Playbook> {
    return this.engine.playbooks.store.create(this.engine.tenantId, parseInput(NewPlaybook, body));
  }

  @Get('playbooks/:id')
  async get(@Param('id') id: string): Promise<Playbook> {
    const playbook = await this.engine.playbooks.store.get(
      this.engine.tenantId,
      parseInput(Id, id),
    );
    if (!playbook) throw new NotFoundException();
    return playbook;
  }

  @Patch('playbooks/:id')
  update(@Param('id') id: string, @Body() body: unknown): Promise<Playbook> {
    return this.engine.playbooks.store.update(
      this.engine.tenantId,
      parseInput(Id, id),
      parseInput(UpdatePlaybook, body),
    );
  }

  @Delete('playbooks/:id')
  @HttpCode(204)
  async remove(@Param('id') id: string): Promise<void> {
    await this.engine.playbooks.store.remove(this.engine.tenantId, parseInput(Id, id));
  }

  @Post('playbooks/:id/run')
  run(@Param('id') id: string): Promise<PlaybookRun> {
    return this.engine.playbooks.runNow(this.engine.tenantId, parseInput(Id, id));
  }

  @Get('playbooks/:id/runs')
  runs(@Param('id') id: string, @Query() query: unknown): Promise<PlaybookRun[]> {
    return this.engine.playbooks.store.runs(
      this.engine.tenantId,
      parseInput(Id, id),
      parseInput(ListRuns, query).limit,
    );
  }

  /** The next few times a schedule fires, for the trigger editor. */
  @Get('schedule-preview')
  preview(@Query() query: unknown): UpcomingRuns {
    const { cron, timeZone } = parseInput(SchedulePreview, query);
    try {
      return { runs: upcomingRuns(cron, timeZone, this.engine.clock.now(), PREVIEW_COUNT) };
    } catch (error) {
      throw new PlaybookError(`Can't read the schedule "${cron}"`, 'invalid', { cause: error });
    }
  }
}
