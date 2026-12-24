import { Controller, Get, Inject } from '@nestjs/common';
import type { WebUi, WebUiFile } from '@tippi/protocol';
import type { Engine } from '../engine.js';
import { ENGINE } from './engine.token.js';
import { UI_POLICY, webUiFiles } from './static-ui.js';

/** What a phone needs to keep a copy of the web UI. */
@Controller('v1/web-ui')
export class WebUiController {
  /** Kept, because the build doesn't change while the engine runs, and is large to read. */
  #files: Promise<WebUiFile[]> | undefined;

  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get()
  async webUi(): Promise<WebUi> {
    this.#files ??= webUiFiles(this.engine.config.webDir);
    try {
      return { policy: UI_POLICY, files: await this.#files };
    } catch (error) {
      this.#files = undefined;
      throw error;
    }
  }
}
