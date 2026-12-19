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
import { Id, RunCommand, type WorkspaceSettings } from '@tippi/protocol';
import type { Engine } from '../engine.js';
import type { RunResult } from '../sandbox/sandbox.js';
import { snapshotBefore } from '../snapshots/before.js';
import { showFolder } from '../workspaces/show-folder.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

/** The workspace pane's terminal (WS-4), and Settings › Workspace (WS-2, WS-3, WS-11). */
@Controller('v1')
export class SandboxController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('workspace-settings')
  async settings(): Promise<WorkspaceSettings> {
    const { sandbox, snapshots, config } = this.engine;
    const [status, available, bytes] = await Promise.all([
      sandbox.status(),
      snapshots.available(),
      snapshots.totalSize(),
    ]);
    return { folder: config.workspaces, sandbox: status, snapshots: { available, bytes } };
  }

  @Post('workspace-settings/show-folder')
  @HttpCode(204)
  async showFolder(): Promise<void> {
    await showFolder(this.engine.config.workspaces);
  }

  /** The user runs a command from the terminal pane, sandboxed like an agent's. */
  @Post('workspaces/:id/sandbox/run')
  @HttpCode(200)
  async run(@Param('id') id: string, @Body() body: unknown): Promise<RunResult> {
    const { command } = parseInput(RunCommand, body);
    const workspaceId = await this.#workspace(id);
    // The user's own commands can be undone too (WS-11).
    await snapshotBefore(this.engine.snapshots, workspaceId, `terminal: ${command}`);
    return this.engine.sandbox.run(workspaceId, {
      argv: ['/bin/bash', '-c', command],
      cwd: await this.engine.files.folder(workspaceId, ''),
      signal: AbortSignal.timeout(10 * 60 * 1000),
      display: command,
    });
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
