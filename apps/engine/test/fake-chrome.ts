import { EventEmitter } from 'node:events';
import type { BrowserContext, Cookie } from 'patchright-core';
import type { LaunchChrome, LaunchOptions } from '../src/browser/launch.js';

/** What the fake page was asked to do, in order. */
export type PageAction = { action: string; ref?: string; value?: unknown };

/** Just enough of a Playwright page: navigation, a snapshot, and acting on refs. */
export class FakePage extends EventEmitter {
  #url = 'about:blank';
  readonly actions: PageAction[] = [];
  readonly frame = { url: () => this.#url };
  readonly keyboard = {
    press: async (key: string) => void this.actions.push({ action: 'press', value: key }),
  };
  readonly mouse = {
    wheel: async (_x: number, y: number) => void this.actions.push({ action: 'wheel', value: y }),
  };
  snapshot = '- button "Buy now" [ref=e1]';
  constructor(readonly owner: FakeContext) {
    super();
  }
  url() {
    return this.#url;
  }
  mainFrame() {
    return this.frame;
  }
  context() {
    return this.owner;
  }
  async title() {
    return `Title of ${this.#url}`;
  }
  async goto(url: string) {
    this.navigate(url);
  }
  navigate(url: string) {
    this.#url = url;
    this.emit('framenavigated', this.frame);
    this.emit('load');
  }
  async waitForLoadState() {}
  async ariaSnapshot() {
    return this.snapshot;
  }
  async screenshot() {
    return Buffer.from('jpeg');
  }
  locator(selector: string) {
    const ref = selector.replace('aria-ref=', '');
    const record = (action: string) => async (value?: unknown) => {
      this.actions.push({ action, ref, value });
    };
    return {
      click: record('click'),
      dblclick: record('dblclick'),
      fill: record('fill'),
      press: record('press'),
      selectOption: record('select'),
      setInputFiles: record('upload'),
    };
  }
  async close() {
    this.owner.open.delete(this);
    this.emit('close');
  }
}

export class FakeContext extends EventEmitter {
  readonly open = new Set<FakePage>([new FakePage(this)]);
  closed = false;
  readonly jar: Cookie[] = [];
  constructor(readonly options: LaunchOptions) {
    super();
  }
  pages() {
    return [...this.open];
  }
  async cookies() {
    return this.jar;
  }
  async addCookies(cookies: Cookie[]) {
    if (cookies.some(({ name }) => name === 'refused')) throw new Error('Invalid cookie fields');
    this.jar.push(...cookies);
  }
  async newPage() {
    const page = new FakePage(this);
    this.open.add(page);
    this.emit('page', page);
    return page;
  }
  /** A page a site in `opener` opened: a popup, or a link opened in a new tab. */
  popup(opener: FakePage, url: string) {
    const page = new FakePage(this);
    this.open.add(page);
    this.emit('page', page);
    opener.emit('popup', page);
    page.navigate(url);
    return page;
  }
  async close() {
    this.closed = true;
    this.emit('close');
  }
}

/** A LaunchChrome that starts fake browsers, kept in `launched`. */
export function fakeLaunch(): { launch: LaunchChrome; launched: FakeContext[] } {
  const launched: FakeContext[] = [];
  return {
    launched,
    launch: async (options) => {
      const context = new FakeContext(options);
      launched.push(context);
      // Only what Browsers and the tools call is there.
      return context as unknown as BrowserContext;
    },
  };
}
