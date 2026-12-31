import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { BrowserInput, type BrowserState, type ChromeSetup, Id } from '@tippi/protocol';
import { NotHandedOver } from '../browser/browsers.js';
import type { Engine } from '../engine.js';
import { log } from '../log.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

/** The agents' browser (TP-301): the Chrome it runs, and each project's browser. */
@Controller('v1')
export class BrowserController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('browser/setup')
  setup(): Promise<ChromeSetup> {
    return this.engine.browser.chrome.refresh();
  }

  /** Download, or Retry: it answers at once and reports progress as events. */
  @Post('browser/setup/download')
  @HttpCode(204)
  download(): void {
    this.engine.browser.chrome
      .download()
      .catch((error: unknown) => log.warn('browser.download_failed', { error: String(error) }));
  }

  @Post('browser/setup/cancel')
  @HttpCode(204)
  cancel(): void {
    this.engine.browser.chrome.cancel();
  }

  /** The menu bar's Stop the browser: every project's. */
  @Post('browser/stop')
  @HttpCode(204)
  async stopAll(): Promise<void> {
    await this.engine.browser.browsers.stopAll();
  }

  @Get('projects/:id/browser')
  async state(@Param('id') id: string): Promise<BrowserState> {
    return this.engine.browser.browsers.state(await this.#project(id));
  }

  @Post('projects/:id/browser/stop')
  @HttpCode(204)
  async stop(@Param('id') id: string): Promise<void> {
    await this.engine.browser.browsers.stop(await this.#project(id));
  }

  /** Show it in a real window, for a passkey or a site that needs one. */
  @Post('projects/:id/browser/pop-out')
  @HttpCode(204)
  async popOut(@Param('id') id: string): Promise<void> {
    await this.engine.browser.browsers.popOut(await this.#project(id));
  }

  @Post('projects/:id/browser/bring-back')
  @HttpCode(204)
  async bringBack(@Param('id') id: string): Promise<void> {
    await this.engine.browser.browsers.bringBack(await this.#project(id));
  }

  /** The user closes one of a chat's tabs; one already gone is closed too. */
  @Delete('sessions/:id/browser/tabs/:tabId')
  @HttpCode(204)
  async closeTab(@Param('id') id: string, @Param('tabId') tabId: string): Promise<void> {
    const { browsers } = this.engine.browser;
    const open = browsers.tabsOf(parseInput(Id, id));
    const tab = open?.tabs.find((each) => each.id === tabId);
    if (tab) await browsers.closeTab(tab);
  }

  /** What the user does on a phone, in a tab handed to them (TP-334). Never logged. */
  @Post('sessions/:id/browser/input')
  @HttpCode(204)
  async input(@Param('id') id: string, @Body() body: unknown): Promise<void> {
    const { tabId, inputs } = parseInput(BrowserInput, body);
    const { browsers } = this.engine.browser;
    const chat = parseInput(Id, id);
    for (const input of inputs) {
      const tab = browsers.find(tabId);
      const isTheirs = tab?.sessionId === chat && tab.handover;
      if (isTheirs) await browsers.input(tab, input);
      // What they pressed may have ended the handover, and then there is nothing left to let go of.
      else if (input.type === 'text' || input.event !== 'up') throw new NotHandedOver();
    }
  }

  async #project(id: string): Promise<string> {
    const row = await this.engine.projects.row(this.engine.tenantId, parseInput(Id, id));
    return row.id;
  }
}
