import { Id, type Memory, NewMemory, UpdateMemory } from '@dotkin/protocol';
import {
  BadRequestException,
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
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

const ListMemories = z.object({
  /** One agent's view: its own memories plus shared ones. Absent: every memory. */
  agentId: Id.optional(),
  q: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** What agents remember: view, search, add, edit and delete (MEM-2, MEM-3). */
@Controller('v1')
export class MemoryController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('memories')
  list(@Query() query: unknown): Promise<Memory[]> {
    const { agentId, q, limit } = parseInput(ListMemories, query);
    return this.engine.memory.search(this.engine.tenantId, agentId, q ?? '', limit);
  }

  @Post('memories')
  async add(@Body() body: unknown): Promise<Memory> {
    const input = parseInput(NewMemory, body);
    await this.#requireAgent(input.agentId);
    return this.engine.memory.remember({
      ...input,
      tenantId: this.engine.tenantId,
      source: { userEdited: true },
    });
  }

  @Patch('memories/:id')
  async update(@Param('id') id: string, @Body() body: unknown): Promise<Memory> {
    const change = parseInput(UpdateMemory, body);
    if (change.agentId) await this.#requireAgent(change.agentId);
    const memory = await this.engine.memory.update(
      this.engine.tenantId,
      parseInput(Id, id),
      change,
    );
    if (!memory) throw new NotFoundException();
    return memory;
  }

  @Delete('memories/:id')
  @HttpCode(204)
  async delete(@Param('id') id: string): Promise<void> {
    const deleted = await this.engine.memory.delete(this.engine.tenantId, parseInput(Id, id));
    if (!deleted) throw new NotFoundException();
  }

  async #requireAgent(agentId: string | null): Promise<void> {
    if (agentId && !(await this.engine.agents.get(this.engine.tenantId, agentId))) {
      throw new BadRequestException({ error: 'Unknown agent' });
    }
  }
}
