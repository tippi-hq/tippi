import { Id, RunCommand, type SandboxStatus } from '@dotkin/protocol';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import type { Engine } from '../engine.js';
import type { RunResult } from '../sandbox/manager.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

/** The workspace pane's terminal and sandbox controls (WS-3, WS-4). */
@Controller('v1/workspaces/:id/sandbox')
export class SandboxController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get()
  async status(@Param('id') id: string): Promise<SandboxStatus> {
    return this.engine.sandbox.status(await this.#workspace(id));
  }

  /** The user runs a command from the terminal pane. Output streams as events. */
  @Post('run')
  @HttpCode(200)
  async run(@Param('id') id: string, @Body() body: unknown): Promise<RunResult> {
    const { command } = parseInput(RunCommand, body);
    return this.engine.sandbox.run(await this.#workspace(id), {
      argv: ['bash', '-c', command],
      signal: AbortSignal.timeout(10 * 60 * 1000),
      display: command,
    });
  }

  @Post('pause')
  @HttpCode(204)
  async pause(@Param('id') id: string): Promise<void> {
    await this.engine.sandbox.pause(await this.#workspace(id));
  }

  async #workspace(id: string): Promise<string> {
    const row = await this.engine.db.kysely
      .selectFrom('workspaces')
      .select('id')
      .where('tenant_id', '=', this.engine.tenantId)
      .where('id', '=', parseInput(Id, id))
      .executeTakeFirst();
    if (!row) throw new NotFoundException();
    return row.id;
  }
}
