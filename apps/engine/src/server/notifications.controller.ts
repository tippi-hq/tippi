import { Body, Controller, Get, HttpCode, Inject, Put } from '@nestjs/common';
import { NotificationSettings } from '@tippi/protocol';
import type { Engine } from '../engine.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

/** What notifies the user, and where (APP-1a). */
@Controller('v1/notifications')
export class NotificationsController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('settings')
  settings(): Promise<NotificationSettings> {
    return this.engine.notifier.settings(this.engine.tenantId);
  }

  @Put('settings')
  @HttpCode(204)
  async setSettings(@Body() body: unknown): Promise<void> {
    await this.engine.notifier.setSettings(
      this.engine.tenantId,
      parseInput(NotificationSettings, body),
    );
  }
}
