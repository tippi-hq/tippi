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
  Put,
  Query,
} from '@nestjs/common';
import {
  type InterpretedSchedule,
  InterpretSchedule,
  type ScheduledJob,
  ScheduledJobsQuery,
  TeamSettings,
  UpdateScheduledJob,
} from '@tippi/protocol';
import type { Engine } from '../engine.js';
import { interpretWhen } from '../schedules/interpret.js';
import { setTeamSettings, teamSettings } from '../team/settings.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

/** Scheduled jobs (TP-248): read, change, run now, pause, delete and undo, from their cards. */
@Controller('v1')
export class ScheduledJobsController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('scheduled-jobs')
  list(@Query() query: unknown): Promise<ScheduledJob[]> {
    return this.engine.jobs.list(this.engine.tenantId, parseInput(ScheduledJobsQuery, query));
  }

  @Get('scheduled-jobs/:id')
  async get(@Param('id') id: string): Promise<ScheduledJob> {
    const job = await this.engine.jobs.view(this.engine.tenantId, id);
    if (!job) throw new NotFoundException('Scheduled job not found');
    return job;
  }

  @Patch('scheduled-jobs/:id')
  async update(@Param('id') id: string, @Body() body: unknown): Promise<ScheduledJob> {
    const change = parseInput(UpdateScheduledJob, body);
    await this.engine.scheduler.edit(this.engine.tenantId, id, change, 'user');
    return this.get(id);
  }

  /** Read "every Monday at 10am" with the job's agent, for the Edit form to show before Save. */
  @Post('scheduled-jobs/:id/interpret')
  async interpret(@Param('id') id: string, @Body() body: unknown): Promise<InterpretedSchedule> {
    const { when } = parseInput(InterpretSchedule, body);
    const job = await this.get(id);
    const agent = await this.engine.agents.get(this.engine.tenantId, job.agentId);
    if (!agent) throw new NotFoundException('Agent not found');
    return interpretWhen(
      {
        db: this.engine.db,
        clock: this.engine.clock,
        models: this.engine.models,
        sandbox: this.engine.sandbox,
        codex: this.engine.codex,
      },
      this.engine.tenantId,
      agent,
      job.projectId,
      when,
      this.engine.timeZone,
    );
  }

  @Post('scheduled-jobs/:id/run')
  @HttpCode(204)
  async run(@Param('id') id: string): Promise<void> {
    await this.engine.scheduler.runNow(this.engine.tenantId, id);
  }

  @Post('scheduled-jobs/:id/pause')
  @HttpCode(204)
  async pause(@Param('id') id: string): Promise<void> {
    await this.engine.scheduler.pause(this.engine.tenantId, id);
  }

  /** Resume a paused job, or undo a delete. */
  @Post('scheduled-jobs/:id/resume')
  @HttpCode(204)
  async resume(@Param('id') id: string): Promise<void> {
    await this.engine.scheduler.resume(this.engine.tenantId, id);
  }

  @Delete('scheduled-jobs/:id')
  @HttpCode(204)
  async remove(@Param('id') id: string): Promise<void> {
    await this.engine.scheduler.remove(this.engine.tenantId, id);
  }

  @Get('team/settings')
  team(): Promise<TeamSettings> {
    return teamSettings(this.engine.db, this.engine.tenantId);
  }

  @Put('team/settings')
  @HttpCode(204)
  async setTeam(@Body() body: unknown): Promise<void> {
    const settings = parseInput(TeamSettings, body);
    await setTeamSettings(this.engine.db, this.engine.clock, this.engine.tenantId, settings);
  }
}
