import { Controller, Get } from '@nestjs/common';
import { API_VERSION, type Health } from '@tippi/protocol';
import { ENGINE_VERSION } from '../version.js';

@Controller('v1/health')
export class HealthController {
  @Get()
  health(): Health {
    return {
      ok: true,
      version: ENGINE_VERSION,
      apiVersion: API_VERSION,
    };
  }
}
