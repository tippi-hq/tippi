import { Body, Controller, Get, HttpCode, Inject, Post, Put } from '@nestjs/common';
import { UpdateSettings, type UpdateStatus } from '@tippi/protocol';
import type { Engine } from '../engine.js';
import { log } from '../log.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

/** Updates (TP-266). Checking and installing take a while: they answer at once and report progress as events. */
@Controller('v1/updates')
export class UpdatesController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get()
  status(): Promise<UpdateStatus> {
    return this.engine.updater.status();
  }

  @Put('settings')
  @HttpCode(204)
  async setSettings(@Body() body: unknown): Promise<void> {
    await this.engine.updater.setInstall(parseInput(UpdateSettings, body).install);
  }

  /** Check for updates, or Try again: the user's own check also retries a build that failed. */
  @Post('check')
  @HttpCode(204)
  check(): void {
    this.engine.updater
      .check(true)
      .catch((error: unknown) => log.error('updates.check_crashed', error));
  }

  @Post('install')
  @HttpCode(204)
  async install(): Promise<void> {
    await this.engine.updater.install();
  }

  /** The user closed the Updated banner. */
  @Post('dismiss')
  @HttpCode(204)
  async dismiss(): Promise<void> {
    await this.engine.updater.dismiss();
  }
}
