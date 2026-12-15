import { Id, type JournalEntry, type Task, TaskState } from '@dotkin/protocol';
import {
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import type { Engine } from '../engine.js';
import { readJournal } from '../tasks/journal.js';
import type { StoredTask } from '../tasks/task-store.js';
import { taskFromRow } from '../tasks/task-store.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

const ListQuery = z.object({
  state: TaskState.optional(),
  sessionId: Id.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** Public shape: internal bookkeeping (tenant, bounce counts) stays inside the engine. */
export function toTaskDto({ tenantId: _tenant, bounces: _bounces, ...task }: StoredTask): Task {
  return task;
}

@Controller('v1')
export class TasksController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('tasks')
  async list(@Query() query: unknown): Promise<Task[]> {
    const { state, sessionId, limit } = parseInput(ListQuery, query);
    let select = this.engine.db.kysely
      .selectFrom('tasks')
      .selectAll()
      .where('tenant_id', '=', this.engine.tenantId)
      .orderBy('created_at', 'desc')
      .limit(limit);
    if (state) select = select.where('state', '=', state);
    if (sessionId) select = select.where('session_id', '=', sessionId);
    return (await select.execute()).map((row) => toTaskDto(taskFromRow(row)));
  }

  @Get('tasks/:id')
  async get(@Param('id') id: string): Promise<Task> {
    return toTaskDto(await this.#find(id));
  }

  @Get('tasks/:id/journal')
  async journal(@Param('id') id: string): Promise<JournalEntry[]> {
    const task = await this.#find(id);
    return readJournal(this.engine.db, this.engine.tenantId, task.id);
  }

  @Post('tasks/:id/pause')
  @HttpCode(204)
  async pause(@Param('id') id: string): Promise<void> {
    await this.engine.runner.pause(this.engine.tenantId, (await this.#find(id)).id);
  }

  @Post('tasks/:id/resume')
  @HttpCode(204)
  async resume(@Param('id') id: string): Promise<void> {
    await this.engine.runner.resume(this.engine.tenantId, (await this.#find(id)).id);
  }

  @Post('tasks/:id/kill')
  @HttpCode(204)
  async kill(@Param('id') id: string): Promise<void> {
    await this.engine.runner.kill(this.engine.tenantId, (await this.#find(id)).id);
  }

  @Get('agents/paused')
  async pausedAll(): Promise<{ paused: boolean }> {
    return { paused: await this.engine.runner.isPausedGlobally(this.engine.tenantId) };
  }

  @Post('agents/pause')
  @HttpCode(204)
  async pauseAll(): Promise<void> {
    await this.engine.runner.setPausedGlobally(this.engine.tenantId, true);
  }

  @Post('agents/resume')
  @HttpCode(204)
  async resumeAll(): Promise<void> {
    await this.engine.runner.setPausedGlobally(this.engine.tenantId, false);
  }

  async #find(id: string): Promise<StoredTask> {
    const task = await this.engine.tasks.get(this.engine.tenantId, parseInput(Id, id));
    if (!task) throw new NotFoundException();
    return task;
  }
}
