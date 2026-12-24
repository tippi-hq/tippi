import { Body, Controller, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { Id, RunCommand, type WorkspaceSettings } from '@tippi/protocol';
import type { Engine } from '../engine.js';
import { showFolder } from '../projects/show-folder.js';
import type { RunResult } from '../sandbox/sandbox.js';
import { shellCommand } from '../sandbox/shell-command.js';
import { snapshotBefore } from '../snapshots/before.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

/** The project pane's terminal (WS-4), and Settings › Workspace (WS-2, WS-3, WS-11). */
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
    return { folder: config.projects, sandbox: status, snapshots: { available, bytes } };
  }

  @Post('workspace-settings/show-folder')
  @HttpCode(204)
  async showFolder(): Promise<void> {
    await showFolder(this.engine.config.projects);
  }

  /** The user runs a command from the terminal pane, sandboxed like an agent's. */
  @Post('projects/:id/sandbox/run')
  @HttpCode(200)
  async run(@Param('id') id: string, @Body() body: unknown): Promise<RunResult> {
    const { command } = parseInput(RunCommand, body);
    const projectId = await this.#project(id, true);
    // The user's own commands can be undone too (WS-11).
    const place = { projectId, sessionId: null };
    await snapshotBefore(this.engine.snapshots, place, `terminal: ${command}`);
    return this.engine.sandbox.run(projectId, {
      argv: shellCommand(command),
      cwd: await this.engine.files.folder(projectId, ''),
      signal: AbortSignal.timeout(10 * 60 * 1000),
      display: command,
    });
  }

  /** With `open`, an archived project is refused: it is read-only. */
  async #project(id: string, open = false): Promise<string> {
    const row = await this.engine.projects.row(
      this.engine.tenantId,
      parseInput(Id, id),
      undefined,
      open,
    );
    return row.id;
  }
}
