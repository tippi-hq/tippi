import { AttentionSettings, type Goal, Id, NewGoal, UpdateGoal } from '@dotkin/protocol';
import {
  Body,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import type { Engine } from '../engine.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

/** Standing goals, discovery reports, digests and quiet hours (PRO-1, PRO-4, PRO-6). */
@Controller('v1')
export class ProactivityController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('agents/:id/goals')
  async goals(@Param('id') id: string): Promise<Goal[]> {
    return this.engine.goals.list(this.engine.tenantId, await this.#agent(id));
  }

  @Post('agents/:id/goals')
  async addGoal(@Param('id') id: string, @Body() body: unknown): Promise<Goal> {
    const { text } = parseInput(NewGoal, body);
    return this.engine.goals.add(this.engine.tenantId, await this.#agent(id), text);
  }

  @Patch('goals/:id')
  updateGoal(@Param('id') id: string, @Body() body: unknown): Promise<Goal> {
    return this.engine.goals.update(
      this.engine.tenantId,
      parseInput(Id, id),
      parseInput(UpdateGoal, body),
    );
  }

  @Post('agents/:id/discover')
  async discover(@Param('id') id: string): Promise<{ taskId: string }> {
    return { taskId: await this.engine.discover(await this.#agent(id)) };
  }

  @Get('settings/attention')
  attention(): Promise<AttentionSettings> {
    return this.engine.attention.settings(this.engine.tenantId);
  }

  @Put('settings/attention')
  setAttention(@Body() body: unknown): Promise<AttentionSettings> {
    return this.engine.attention.setSettings(
      this.engine.tenantId,
      parseInput(AttentionSettings, body),
    );
  }

  async #agent(id: string): Promise<string> {
    const agent = await this.engine.agents.get(this.engine.tenantId, parseInput(Id, id));
    if (!agent) throw new NotFoundException({ error: 'No such agent' });
    return agent.id;
  }
}
