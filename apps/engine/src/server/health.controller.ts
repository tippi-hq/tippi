import { Controller, Get, Inject } from '@nestjs/common';
import { API_VERSION, type Health } from '@tippi/protocol';
import type { Engine } from '../engine.js';
import { ENGINE } from './engine.token.js';

@Controller('v1/health')
export class HealthController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get()
  health(): Health {
    return {
      ok: true,
      version: this.engine.config.release.version,
      apiVersion: API_VERSION,
    };
  }
}
