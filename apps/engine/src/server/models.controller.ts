import {
  AddModelSource,
  type AvailableModel,
  type DetectedSource,
  Id,
  type ModelAlias,
  type ModelSource,
  SetModelAlias,
} from '@dotkin/protocol';
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Put } from '@nestjs/common';
import type { Engine } from '../engine.js';
import { detectLocalSources } from '../models/discovery.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

/** Model sources and aliases (MOD-1..3, AGT-3). Keys go in and are never sent back. */
@Controller('v1/models')
export class ModelsController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('sources')
  sources(): Promise<ModelSource[]> {
    return this.engine.models.listSources(this.engine.tenantId);
  }

  @Post('sources')
  addSource(@Body() body: unknown): Promise<ModelSource> {
    return this.engine.models.addSource(this.engine.tenantId, parseInput(AddModelSource, body));
  }

  @Delete('sources/:id')
  @HttpCode(204)
  async removeSource(@Param('id') id: string): Promise<void> {
    await this.engine.models.removeSource(this.engine.tenantId, parseInput(Id, id));
  }

  @Get('sources/:id/models')
  models(@Param('id') id: string): Promise<AvailableModel[]> {
    return this.engine.models.models(this.engine.tenantId, parseInput(Id, id));
  }

  /** Local model servers and subscription CLIs found on this machine (MOD-2, MOD-3). */
  @Get('detect')
  async detect(): Promise<DetectedSource[]> {
    const { detectCliAgents } = await import('../cli-agents/cli-agents.js');
    const [local, cli] = await Promise.all([detectLocalSources(), detectCliAgents()]);
    return [...local, ...cli];
  }

  @Get('aliases')
  aliases(): Promise<ModelAlias[]> {
    return this.engine.models.listAliases(this.engine.tenantId);
  }

  @Put('aliases')
  @HttpCode(204)
  async setAlias(@Body() body: unknown): Promise<void> {
    await this.engine.models.setAlias(this.engine.tenantId, parseInput(SetModelAlias, body));
  }
}
