import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserState, BrowserTab, LiveInput, Task } from '@tippi/protocol';
import type { BrowserContext, CDPSession, Cookie, Download, Page } from 'patchright-core';
import type { Clock } from '../clock.js';
import { newId } from '../ids.js';
import { log } from '../log.js';
import type { ChromeInstall } from './chrome.js';
import { dispatchInput } from './input.js';
import type { LaunchChrome } from './launch.js';
import { saveDownload } from './transfers.js';

/**
 * A chat's tabs close after this long without activity in it, and a browser with no tabs left
 * after this long unused: until then, logins that last only while Chrome runs are kept.
 */
const IDLE_MS = 60 * 60_000;
const IDLE_CHECK_MS = 60_000;

export interface BrowsersDeps {
  chrome: Pick<ChromeInstall, 'executable' | 'release'>;
  launch: LaunchChrome;
  /** Profiles live here, one per project: never in a project folder, where scripts can read. */
  profiles: string;
  /**
   * The project's Downloads folder, where downloads go, by its real path once it's sure to be
   * inside the project. Saved files are told to the agent as `Downloads/<name>`.
   */
  downloads(projectId: string): Promise<string>;
  clock: Clock;
  onState(state: BrowserState): void;
  /** A handed-over tab moved on to the next step, or is gone: the handover is over. */
  onHandoverDone(approvalId: string): void;
  /** A tab is gone for good, not only reopening. */
  onTabClosed(tabId: string): void;
  /** Whether a chat, or a task without one, has work that hasn't ended. */
  isWorking(sessionId: string): Promise<boolean>;
}

/** One of a chat's tabs. */
export interface Tab {
  id: string;
  sessionId: string;
  page: Page;
  title: string;
  /** The user has it, from `from`: the agent waits until the page moves on or it is handed back. */
  /** A popup it opened is the user's too, with `from` null: only the tab handed over ends it. */
  handover: { approvalId: string; from: string | null } | null;
  /** Saved since the agent last looked, as project paths. */
  downloads: string[];
  cdp: CDPSession | undefined;
}

/** What a tab keeps when its browser restarts. */
type Kept = Pick<Tab, 'id' | 'handover'>;

interface ProjectBrowser {
  projectId: string;
  window: boolean;
  state: BrowserState['state'];
  context: BrowserContext | undefined;
  /** The Chrome it runs, released to `chrome` once it closes. */
  executable: string | undefined;
  starting: Promise<BrowserContext> | undefined;
  /** A Pop out or Bring back under way: a Stop waits for it, then closes what it opened. */
  restarting: Promise<void> | undefined;
  tabs: Map<string, Tab>;
  /** The tab each chat's agent used last, which its next step acts in. */
  current: Map<string, string>;
  /** When something last happened in each chat with tabs, kept through a restart. */
  activeAt: Map<string, number>;
  /** Session cookies on their way through a restart, which Chrome forgets. Never written down. */
  cookies: Cookie[];
  /** Tasks using it, by id, with the chat each acts for: a Stop tells them from later ones. */
  tasks: Map<string, string>;
  /** Tabs open one at a time, so two chats never take the same new page. */
  openQueue: Promise<unknown>;
  usedAt: number;
  viewers: number;
}

export class ChromeMissing extends Error {
  constructor() {
    super('Chrome isn’t downloaded yet');
    this.name = 'ChromeMissing';
  }
}

export class BrowserStopped extends Error {
  constructor() {
    super(
      'The user stopped the browser. Don’t open it again in this reply: say what you did and what is left.',
    );
    this.name = 'BrowserStopped';
  }
}

export class NotHandedOver extends Error {
  constructor() {
    super('The agent has this tab');
    this.name = 'NotHandedOver';
  }
}

class NoPage extends Error {
  constructor() {
    super(
      'There is no page to act on: none was opened, or its tab was closed. Use browser_open to open one.',
    );
    this.name = 'NoPage';
  }
}

/** How frames for the live view are made. */
export interface FrameSize {
  /** Of the JPEG, up to 100. */
  quality: number;
  maxWidth: number;
  maxHeight: number;
}

/**
 * The agents' browsers: one Chrome per project, headless and shown only in tippi's live view,
 * with each chat in its own tabs. Chats in a project share its profile and so its logins.
 */
export class Browsers {
  readonly #browsers = new Map<string, ProjectBrowser>();
  /** Tasks whose browser the user stopped: they don't open it again. */
  readonly #stopped = new Set<string>();
  readonly #idle: NodeJS.Timeout;

  constructor(private readonly deps: BrowsersDeps) {
    this.#idle = setInterval(() => {
      this.#closeIdle().catch((error: unknown) => log.error('browser.idle_close_failed', error));
    }, IDLE_CHECK_MS);
    this.#idle.unref();
  }

  state(projectId: string): BrowserState {
    const browser = this.#browsers.get(projectId);
    return {
      projectId,
      state: browser?.state ?? 'closed',
      tabs: browser ? [...browser.tabs.values()].map(tabOf) : [],
    };
  }

  /** Projects whose browser is open, for the menu bar. */
  running(): string[] {
    return [...this.#browsers.values()]
      .filter((browser) => browser.state !== 'closed')
      .map((browser) => browser.projectId);
  }

  /**
   * The tab an agent acts in: one it names, its chat's current one, or a new one, unless it
   * `mustExist`.
   */
  async tab(
    where: { projectId: string; sessionId: string; taskId: string },
    options: { tabId?: string; newTab?: boolean; mustExist?: boolean } = {},
  ): Promise<Tab> {
    if (this.#stopped.has(where.taskId)) throw new BrowserStopped();
    // Known as a user before Chrome starts, so a Stop meanwhile stops this task too.
    const browser = this.#record(where.projectId);
    browser.tasks.set(where.taskId, where.sessionId);
    if (browser.restarting) {
      // Its tabs are on their way back.
      await this.#restarted(browser);
      this.#stillGoing(browser, where.taskId);
    }
    const current = () => browser.tabs.get(browser.current.get(where.sessionId) ?? '');
    if (options.mustExist && !current()) throw new NoPage();
    await this.#running(where.projectId);
    this.#stillGoing(browser, where.taskId);
    this.#used(browser, where.sessionId);
    let tab: Tab | undefined;
    if (options.tabId) {
      tab = browser.tabs.get(options.tabId);
      if (tab?.sessionId !== where.sessionId) {
        throw new Error('No such tab in this chat. Use browser_tabs to list them.');
      }
    } else if (!options.newTab) {
      tab = current();
    }
    if (!tab) {
      if (options.mustExist) throw new NoPage();
      const opened = await this.#open(browser, where.sessionId);
      try {
        this.#stillGoing(browser, where.taskId);
      } catch (error) {
        await this.closeTab(opened);
        throw error;
      }
      tab = opened;
    }
    browser.current.set(where.sessionId, tab.id);
    return tab;
  }

  /** While Chrome started or a tab opened, the user may have stopped the browser or the task. */
  #stillGoing(browser: ProjectBrowser, taskId: string): void {
    if (this.#stopped.has(taskId)) throw new BrowserStopped();
    if (!browser.tasks.has(taskId)) {
      throw new Error('The browser closed, or the task ended, while it was opening');
    }
  }

  /** A chat's tabs, wherever its browser is. */
  tabsOf(sessionId: string): { projectId: string; tabs: Tab[] } | undefined {
    for (const browser of this.#browsers.values()) {
      const tabs = [...browser.tabs.values()].filter((tab) => tab.sessionId === sessionId);
      if (tabs.length > 0) return { projectId: browser.projectId, tabs };
    }
    return undefined;
  }

  /** The tab a chat's agent used last, without opening one. */
  current(sessionId: string): Tab | undefined {
    for (const browser of this.#browsers.values()) {
      const id = browser.current.get(sessionId);
      const tab = id === undefined ? undefined : browser.tabs.get(id);
      if (tab) return tab;
    }
    return undefined;
  }

  find(tabId: string): Tab | undefined {
    for (const browser of this.#browsers.values()) {
      const tab = browser.tabs.get(tabId);
      if (tab) return tab;
    }
    return undefined;
  }

  /** Whether a tab is open, or on its way back in a browser that is restarting. */
  async isOpen(projectId: string, tabId: string): Promise<boolean> {
    const browser = this.#browsers.get(projectId);
    if (!browser) return false;
    await this.#restarted(browser);
    return browser.tabs.has(tabId);
  }

  /** Close a tab the agent or the user is done with. */
  async closeTab(tab: Tab): Promise<void> {
    await tab.page.close().catch(() => undefined);
  }

  /** Close every tab that matches, those of a browser that is restarting once they are back. */
  async closeTabs(matches: (tab: Tab, projectId: string) => boolean): Promise<void> {
    await Promise.all(
      [...this.#browsers.values()].map(async (browser) => {
        await this.#restarted(browser);
        const tabs = [...browser.tabs.values()].filter((tab) => matches(tab, browser.projectId));
        await Promise.all(tabs.map((tab) => this.closeTab(tab)));
      }),
    );
  }

  /** Something happened in a chat: its tabs stay open for another hour. */
  touch(sessionId: string): void {
    for (const browser of this.#browsers.values()) {
      if (browser.activeAt.has(sessionId)) this.#used(browser, sessionId);
    }
  }

  /**
   * A task ended. Its chat's tabs stay open for the next message. A task without a chat has tabs
   * of its own, which nobody can come back to: they close, except one the user still has.
   */
  async taskEnded({ id, sessionId }: Pick<Task, 'id' | 'sessionId'>): Promise<void> {
    this.#stopped.delete(id);
    for (const browser of this.#browsers.values()) browser.tasks.delete(id);
    if (sessionId !== null) {
      this.touch(sessionId);
      return;
    }
    await this.closeTabs((tab) => tab.sessionId === id && !tab.handover);
  }

  /** Hand a tab to the user: the agent leaves it alone until the page moves on. */
  handOver(tabId: string, approvalId: string): void {
    const tab = this.find(tabId);
    // Gone, or the user has it for another step already: this one is over at once.
    if (!tab || (tab.handover && tab.handover.approvalId !== approvalId)) {
      queueMicrotask(() => this.deps.onHandoverDone(approvalId));
      return;
    }
    tab.handover = { approvalId, from: tab.page.url() };
    this.#emitTab(tab);
  }

  /** The handover was answered, whoever answered it: the agent has the tab again. */
  handBack(approvalId: string): void {
    for (const browser of this.#browsers.values()) {
      for (const tab of browser.tabs.values()) {
        if (tab.handover?.approvalId !== approvalId) continue;
        tab.handover = null;
        this.#emit(browser);
      }
    }
  }

  /**
   * Stop a project's browser, as the user asked. Tasks that were using it don't reopen it, and
   * handovers in it are over.
   */
  async stop(projectId: string): Promise<void> {
    const browser = this.#browsers.get(projectId);
    if (!browser) return;
    for (const task of browser.tasks.keys()) this.#stopped.add(task);
    await this.#close(browser);
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.#browsers.keys()].map((projectId) => this.stop(projectId)));
  }

  /** The engine is shutting down. */
  async close(): Promise<void> {
    clearInterval(this.#idle);
    await Promise.all([...this.#browsers.values()].map((browser) => this.#close(browser)));
  }

  /** The project is deleted: its profile, with its logins, goes too. */
  async removeProfile(projectId: string): Promise<void> {
    await this.stop(projectId);
    await rm(join(this.deps.profiles, projectId), { recursive: true, force: true });
  }

  /** Show the browser in a real window: it restarts with the same profile, and tabs reload. */
  popOut(projectId: string): Promise<void> {
    return this.#restart(projectId, true);
  }

  /** Back to the live view only. */
  bringBack(projectId: string): Promise<void> {
    return this.#restart(projectId, false);
  }

  /** Frames of a tab for the live view, until the returned function is called. */
  async screencast(
    tab: Tab,
    onFrame: (frame: { data: string; width: number; height: number }) => Promise<void>,
    size: FrameSize = { quality: 70, maxWidth: 1600, maxHeight: 1200 },
  ): Promise<() => Promise<void>> {
    const browser = this.#owner(tab);
    if (browser) browser.viewers += 1;
    const session = await tab.page.context().newCDPSession(tab.page);
    session.on('Page.screencastFrame', (frame) => {
      // Acknowledged once sent, so a slow app gets fewer frames rather than a backlog.
      void onFrame({
        data: frame.data,
        width: frame.metadata.deviceWidth,
        height: frame.metadata.deviceHeight,
      })
        .then(() => session.send('Page.screencastFrameAck', { sessionId: frame.sessionId }))
        .catch(() => undefined);
    });
    await session.send('Page.startScreencast', { format: 'jpeg', ...size });
    return async () => {
      if (browser) browser.viewers -= 1;
      await session.send('Page.stopScreencast').catch(() => undefined);
      await session.detach().catch(() => undefined);
    };
  }

  /** The user's mouse and keys, from the live view: only into a tab handed to them. */
  async input(tab: Tab, input: LiveInput): Promise<void> {
    if (!tab.handover) throw new NotHandedOver();
    tab.cdp ??= await tab.page.context().newCDPSession(tab.page);
    await dispatchInput(tab.cdp, input);
  }

  /** Saved downloads the agent hasn't heard about, as project paths. */
  takeDownloads(tab: Tab): string[] {
    return tab.downloads.splice(0);
  }

  /** The project's browser, started if it isn't; `window` picks how a start shows it. */
  #record(projectId: string): ProjectBrowser {
    let browser = this.#browsers.get(projectId);
    if (!browser) {
      browser = {
        projectId,
        window: false,
        state: 'closed',
        context: undefined,
        executable: undefined,
        starting: undefined,
        restarting: undefined,
        tabs: new Map(),
        current: new Map(),
        activeAt: new Map(),
        cookies: [],
        tasks: new Map(),
        openQueue: Promise.resolve(),
        usedAt: this.deps.clock.now(),
        viewers: 0,
      };
      this.#browsers.set(projectId, browser);
    }
    return browser;
  }

  async #running(projectId: string, window = false): Promise<ProjectBrowser> {
    const browser = this.#record(projectId);
    if (browser.context) return browser;
    if (!browser.starting) browser.window = window;
    const open = browser;
    open.starting ??= this.#start(open).finally(() => {
      open.starting = undefined;
    });
    await open.starting;
    return open;
  }

  async #start(browser: ProjectBrowser): Promise<BrowserContext> {
    const executable = await this.deps.chrome.executable();
    if (!executable) throw new ChromeMissing();
    const profile = join(this.deps.profiles, browser.projectId);
    let context: BrowserContext;
    try {
      await mkdir(profile, { recursive: true });
      context = await this.deps.launch({ executable, profile, window: browser.window });
    } catch (error) {
      await this.deps.chrome.release(executable);
      throw error;
    }
    let isClosed = false;
    context.on('close', () => {
      // Closed under us: the window was closed, or Chrome quit.
      isClosed = true;
      if (browser.context !== context) return;
      this.#release(this.#forget(browser));
    });
    // Before any page opens, so none is asked to sign in again.
    await addCookies(context, browser.cookies.splice(0));
    if (isClosed) {
      await this.deps.chrome.release(executable);
      throw new Error('The browser closed');
    }
    if (browser.window) {
      for (const page of context.pages()) this.#watchBrowsing(browser, page);
      context.on('page', (page) => this.#watchBrowsing(browser, page));
    }
    browser.context = context;
    // However long ago it was last used, it isn't closed just as it opens.
    this.#used(browser, undefined);
    browser.executable = executable;
    browser.state = browser.window ? 'window' : 'running';
    this.#emit(browser);
    return context;
  }

  /**
   * In a real window the user may browse without a message to any chat, so going to another page
   * counts as activity: of the tab's chat, or of the browser alone in a tab the user opened. A
   * page that changes its own address counts too: Chrome doesn't tell that from a user's click in
   * a single-page app. Hidden, only the agent browses, so there it mustn't keep its tab open.
   */
  #watchBrowsing(browser: ProjectBrowser, page: Page): void {
    let at = page.url();
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return;
      const from = at;
      at = frame.url();
      if (!movedOn(from, at)) return;
      const tab = [...browser.tabs.values()].find((each) => each.page === page);
      this.#used(browser, tab?.sessionId);
    });
  }

  #used(browser: ProjectBrowser, sessionId: string | undefined): void {
    browser.usedAt = this.deps.clock.now();
    if (sessionId !== undefined) browser.activeAt.set(sessionId, browser.usedAt);
  }

  #open(browser: ProjectBrowser, sessionId: string, kept?: Kept): Promise<Tab> {
    const opened = browser.openQueue.then(() => this.#openNow(browser, sessionId, kept));
    browser.openQueue = opened.catch(() => undefined);
    return opened;
  }

  async #openNow(browser: ProjectBrowser, sessionId: string, kept?: Kept): Promise<Tab> {
    const context = browser.context;
    if (!context) throw new Error('The browser closed');
    const known = new Set([...browser.tabs.values()].map((tab) => tab.page));
    // Chrome starts with one blank page; the first tab uses it.
    const page =
      context.pages().find((each) => !known.has(each) && each.url() === 'about:blank') ??
      (await context.newPage());
    return this.#register(browser, sessionId, page, kept);
  }

  #register(browser: ProjectBrowser, sessionId: string, page: Page, kept?: Kept): Tab {
    const tab: Tab = {
      id: kept?.id ?? newId(),
      sessionId,
      page,
      title: '',
      handover: kept?.handover ?? null,
      downloads: [],
      cdp: undefined,
    };
    browser.tabs.set(tab.id, tab);
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return;
      this.#emitTab(tab);
      const handover = tab.handover;
      if (handover?.from != null && movedOn(handover.from, frame.url())) {
        this.deps.onHandoverDone(handover.approvalId);
      }
    });
    page.on('load', () => {
      page.title().then(
        (title) => {
          tab.title = title;
          this.#emitTab(tab);
        },
        () => undefined,
      );
    });
    page.on('download', (download) => void this.#save(browser, tab, download));
    // A popup, or a link opened in a new tab, is the chat's whose tab opened it.
    page.on('popup', (popup) => {
      if (browser.tabs.get(tab.id)?.page !== page) return;
      const handover = tab.handover && { approvalId: tab.handover.approvalId, from: null };
      const opened = this.#register(browser, tab.sessionId, popup, { id: newId(), handover });
      browser.current.set(opened.sessionId, opened.id);
    });
    page.on('close', () => {
      if (browser.tabs.get(tab.id)?.page !== page) return;
      browser.tabs.delete(tab.id);
      this.#gone(browser, tab);
      this.#emit(browser);
    });
    this.#emit(browser);
    return tab;
  }

  /** A tab closed, or didn't come back from a restart. */
  #gone(
    browser: ProjectBrowser,
    { id, sessionId, handover }: Pick<Tab, 'id' | 'sessionId' | 'handover'>,
  ): void {
    const next = [...browser.tabs.values()].filter((each) => each.sessionId === sessionId).at(-1);
    if (!next) {
      browser.current.delete(sessionId);
      browser.activeAt.delete(sessionId);
    } else if (browser.current.get(sessionId) === id) {
      // The agent goes on in the newest one left, such as the page whose popup this was.
      browser.current.set(sessionId, next.id);
    }
    if (handover?.from != null) this.deps.onHandoverDone(handover.approvalId);
    this.deps.onTabClosed(id);
  }

  async #save(browser: ProjectBrowser, tab: Tab, download: Download): Promise<void> {
    try {
      const source = await download.path();
      // Checked once the download is done, just before the file is created there.
      const folder = await this.deps.downloads(browser.projectId);
      const name = await saveDownload(folder, download.suggestedFilename(), source);
      await download.delete();
      tab.downloads.push(`Downloads/${name}`);
    } catch (error) {
      log.warn('browser.download_failed', { error: String(error) });
    }
  }

  /** One restart at a time: the next waits until Chrome has let go of the profile. */
  #restart(projectId: string, window: boolean): Promise<void> {
    const browser = this.#record(projectId);
    const before = browser.restarting?.catch(() => undefined);
    const restart = (before ?? Promise.resolve())
      .then(() => this.#restartNow(projectId, window))
      .finally(() => {
        if (browser.restarting === restart) browser.restarting = undefined;
      });
    browser.restarting = restart;
    return restart;
  }

  /** Once no restart is under way: another may be asked for during the first. */
  async #restarted(browser: ProjectBrowser): Promise<void> {
    while (browser.restarting) await browser.restarting.catch(() => undefined);
  }

  async #restartNow(projectId: string, window: boolean): Promise<void> {
    const browser = this.#browsers.get(projectId);
    const cookies = browser?.context ? await sessionCookies(browser.context) : [];
    if (!browser?.context) {
      // Nothing open: popping out opens it straight into a window.
      if (window) await this.#running(projectId, true);
      return;
    }
    if (browser.window === window) return;
    const tabs = [...browser.tabs.values()].map((tab) => ({ ...tab, url: tab.page.url() }));
    browser.state = 'reopening';
    this.#emit(browser);
    const old = browser.context;
    // Cleared first, so the old context closing isn't taken for the browser stopping.
    browser.context = undefined;
    browser.tabs.clear();
    browser.cookies = cookies;
    await old.close().catch(() => undefined);
    this.#release(browser.executable);
    browser.executable = undefined;
    const missing = new Set(tabs);
    try {
      await this.#running(projectId, window);
      for (const tab of tabs) {
        // The user just asked for it, here or in a window: it mustn't close right after.
        this.#used(browser, tab.sessionId);
        // The same id, so the chat and any handover keep their tab; the reload isn't moving on.
        const { page } = await this.#open(browser, tab.sessionId, {
          id: tab.id,
          handover: tab.handover && { ...tab.handover, from: tab.handover.from && tab.url },
        });
        missing.delete(tab);
        if (tab.url !== 'about:blank') {
          void page.goto(tab.url, { waitUntil: 'commit' }).catch(() => undefined);
        }
      }
    } catch (error) {
      // Chrome didn't start, or was closed as its tabs came back: these don't.
      for (const tab of missing) this.#gone(browser, tab);
      if (!browser.context) this.#forget(browser);
      throw error;
    }
  }

  async #close(browser: ProjectBrowser): Promise<void> {
    // Chrome still starting is closed once it is up, rather than coming up after a Stop.
    await this.#restarted(browser);
    await browser.starting?.catch(() => undefined);
    const context = browser.context;
    const executable = this.#forget(browser);
    await context
      ?.close()
      .catch((error: unknown) => log.warn('browser.close_failed', { error: String(error) }));
    this.#release(executable);
  }

  /** Its Chrome is gone, or going: `#close` releases the copy once Chrome has quit. */
  #forget(browser: ProjectBrowser): string | undefined {
    const { executable } = browser;
    const tabs = [...browser.tabs.values()];
    browser.executable = undefined;
    browser.context = undefined;
    browser.tabs.clear();
    browser.current.clear();
    browser.activeAt.clear();
    browser.cookies = [];
    browser.tasks.clear();
    browser.window = false;
    browser.state = 'closed';
    // A popup of a tab the user was handed shares its handover.
    const handovers = new Set(tabs.flatMap(({ handover }) => handover?.approvalId ?? []));
    for (const approvalId of handovers) this.deps.onHandoverDone(approvalId);
    for (const { id } of tabs) this.deps.onTabClosed(id);
    this.#emit(browser);
    return executable;
  }

  #release(executable: string | undefined): void {
    if (!executable) return;
    this.deps.chrome.release(executable).catch((error: unknown) => {
      log.warn('browser.chrome_release_failed', { error: String(error) });
    });
  }

  async #closeIdle(): Promise<void> {
    for (const browser of this.#browsers.values()) {
      const chats = new Set([...browser.tabs.values()].map((tab) => tab.sessionId));
      for (const sessionId of chats) {
        const isIdle = () => this.#isPast(browser.activeAt.get(sessionId) ?? browser.usedAt);
        // Asked again after the wait: a message may have come meanwhile.
        if (!isIdle() || (await this.deps.isWorking(sessionId)) || !isIdle()) continue;
        // Tabs on their way back in a restart aren't here, and start their hour again.
        const left = [...browser.tabs.values()].filter(
          (tab) => tab.sessionId === sessionId && !tab.handover,
        );
        await Promise.all(left.map((tab) => this.closeTab(tab)));
      }
      const idle =
        browser.context &&
        browser.tabs.size === 0 &&
        browser.viewers === 0 &&
        this.#isPast(browser.usedAt);
      if (idle) await this.#close(browser);
    }
  }

  #isPast(usedAt: number): boolean {
    return this.deps.clock.now() - usedAt >= IDLE_MS;
  }

  #owner(tab: Tab): ProjectBrowser | undefined {
    return [...this.#browsers.values()].find((browser) => browser.tabs.get(tab.id) === tab);
  }

  #emitTab(tab: Tab): void {
    const browser = this.#owner(tab);
    if (browser) this.#emit(browser);
  }

  #emit(browser: ProjectBrowser): void {
    this.deps.onState(this.state(browser.projectId));
  }
}

/** The cookies Chrome forgets when it quits, which many sites keep a login in. */
async function sessionCookies(context: BrowserContext): Promise<Cookie[]> {
  try {
    return (await context.cookies()).filter((cookie) => cookie.expires === -1);
  } catch (error) {
    log.warn('browser.cookies_unread', { error: errorName(error) });
    return [];
  }
}

/** One at a time: a cookie Chrome refuses mustn't take the others with it. */
async function addCookies(context: BrowserContext, cookies: Cookie[]): Promise<void> {
  await Promise.all(
    cookies.map((cookie) =>
      context.addCookies([cookie]).catch((error: unknown) => {
        log.warn('browser.cookie_refused', { error: errorName(error) });
      }),
    ),
  );
}

/** Not its message, which may quote a cookie. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function tabOf(tab: Tab): BrowserTab {
  return {
    id: tab.id,
    sessionId: tab.sessionId,
    url: tab.page.url(),
    title: tab.title,
    handoverId: tab.handover?.approvalId ?? null,
  };
}

/** The page went on to another one: a jump within the same page doesn't count. */
export function movedOn(from: string, to: string): boolean {
  const strip = (url: string) => url.split('#')[0];
  return strip(from) !== strip(to);
}
