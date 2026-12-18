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
} from '@nestjs/common';
import {
  type Agent,
  type AgentUsage,
  HireAgent,
  Id,
  type RoleSummary,
  type Session,
  UpdateAgent,
} from '@tippi/protocol';
import { roleSummary } from '../agents/roles.js';
import type { Engine } from '../engine.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

/** Roles and agents (AGT-1, AGT-2, AGT-4). */
@Controller('v1')
export class AgentsController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('roles')
  async roles(): Promise<RoleSummary[]> {
    return (await this.engine.roles()).map(roleSummary);
  }

  @Get('agents')
  list(): Promise<Agent[]> {
    return this.engine.agents.list(this.engine.tenantId);
  }

  @Post('agents')
  hire(@Body() body: unknown): Promise<{ agent: Agent; session: Session }> {
    return this.engine.agents.hire(this.engine.tenantId, parseInput(HireAgent, body));
  }

  @Get('agents/:id')
  async get(@Param('id') id: string): Promise<Agent> {
    const agent = await this.engine.agents.get(this.engine.tenantId, parseInput(Id, id));
    if (!agent) throw new NotFoundException();
    return agent;
  }

  @Patch('agents/:id')
  async update(@Param('id') id: string, @Body() body: unknown): Promise<Agent> {
    const agent = await this.engine.agents.update(
      this.engine.tenantId,
      parseInput(Id, id),
      parseInput(UpdateAgent, body),
    );
    if (!agent) throw new NotFoundException();
    // The menu bar names each chat's agent; a rename raises no chat event.
    this.engine.recentChats.refresh();
    return agent;
  }

  @Delete('agents/:id')
  @HttpCode(204)
  async fire(@Param('id') id: string): Promise<void> {
    await this.engine.agents.fire(this.engine.tenantId, parseInput(Id, id));
  }

  @Get('agents/:id/usage')
  usage(@Param('id') id: string): Promise<AgentUsage> {
    return this.engine.agents.usage(this.engine.tenantId, parseInput(Id, id));
  }
}
