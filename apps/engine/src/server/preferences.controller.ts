import { Body, Controller, Get, Inject, Patch } from '@nestjs/common';
import { type AppPreferences, UpdateAppPreferences } from '@tippi/protocol';
import type { Engine } from '../engine.js';
import { appPreferences, updateAppPreferences } from '../preferences.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

/** How the app looks and behaves, from Settings (TP-309). */
@Controller('v1/preferences')
export class PreferencesController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get()
  preferences(): Promise<AppPreferences> {
    return appPreferences(this.engine.db, this.engine.tenantId);
  }

  @Patch()
  update(@Body() body: unknown): Promise<AppPreferences> {
    const change = parseInput(UpdateAppPreferences, body);
    return updateAppPreferences(this.engine.db, this.engine.clock, this.engine.tenantId, change);
  }
}
