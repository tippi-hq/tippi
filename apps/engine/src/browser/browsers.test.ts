import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserState } from '@tippi/protocol';
import type { Cookie, Page } from 'patchright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type FakePage, fakeLaunch } from '../../test/fake-chrome.js';
import { BrowserStopped, Browsers, ChromeMissing, movedOn } from './browsers.js';

const where = { projectId: 'project-1', sessionId: 'chat-1', taskId: 'task-1' };
/** The task of `where`. */
const reply = { id: 'task-1', sessionId: 'chat-1' };
const MINUTE = 60_000;
const cookie: Cookie = {
  name: 'session',
  value: 'secret',
  domain: 'shop.example',
  path: '/',
  expires: -1,
  httpOnly: true,
  secure: true,
  sameSite: 'Lax',
};

function setup(
  options: {
    executable?: string;
    launching?: Promise<void>;
    onLaunch?: (window: boolean) => void;
    onState?: (state: BrowserState) => void;
    isWorking?: () => Promise<boolean>;
  } = {},
) {
  let now = 1_000;
  // Only the check for what was left open: the rest runs in real time.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { launch, launched } = fakeLaunch();
  const states: BrowserState[] = [];
  const handoversDone: string[] = [];
  const released: string[] = [];
  const tabsClosed: string[] = [];
  const working = new Set<string>();
  let asked = () => {};
  const browsers = new Browsers({
    chrome: {
      executable: async () => ('executable' in options ? options.executable : '/chrome'),
      release: async (executable) => void released.push(executable),
    },
    launch: async (launchOptions) => {
      await options.launching;
      options.onLaunch?.(launchOptions.window);
      return launch(launchOptions);
    },
    profiles: mkdtempSync(join(tmpdir(), 'tippi-profiles-')),
    downloads: async () => mkdtempSync(join(tmpdir(), 'tippi-downloads-')),
    clock: { now: () => now },
    onState: (state) => {
      states.push(state);
      options.onState?.(state);
    },
    onHandoverDone: (approvalId) => handoversDone.push(approvalId),
    onTabClosed: (tabId) => tabsClosed.push(tabId),
    isWorking: async (sessionId) => {
      asked();
      return options.isWorking?.() ?? working.has(sessionId);
    },
  });
  return {
    browsers,
    launched,
    states,
    handoversDone,
    released,
    tabsClosed,
    working,
    /** Runs `listener` when the browser asks whether a chat has work. */
    whenAsked: (listener: () => void) => {
      asked = listener;
    },
    /** Time passes, and what was left open is checked at the end of it. */
    later: async (ms: number) => {
      now += ms;
      await vi.advanceTimersByTimeAsync(MINUTE);
    },
  };
}

const pageOf = (page: Page) => page as unknown as FakePage;

describe('Browsers', () => {
  const opened: Browsers[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((browsers) => browsers.close()));
    vi.useRealTimers();
  });
  const start = (options?: Parameters<typeof setup>[0]) => {
    const made = setup(options);
    opened.push(made.browsers);
    return made;
  };

  it('starts one headless Chrome per project, with the project’s own profile', async () => {
    const { browsers, launched } = start();
    const first = await browsers.tab(where);
    await browsers.tab({ ...where, sessionId: 'chat-2', taskId: 'task-2' });
    await browsers.tab({ ...where, projectId: 'project-2' });
    expect(launched).toHaveLength(2);
    expect(launched[0]?.options.window).toBe(false);
    expect(launched[0]?.options.profile).toMatch(/project-1$/);
    expect(launched[1]?.options.profile).toMatch(/project-2$/);
    // Chrome's own first blank page becomes the first tab.
    expect(first.page).toBe(launched[0]?.pages()[0]);
  });

  it('gives two chats opening tabs at once a page each', async () => {
    const { browsers } = start();
    const [first, second] = await Promise.all([
      browsers.tab(where),
      browsers.tab({ ...where, sessionId: 'chat-2', taskId: 'task-2' }),
    ]);
    expect(first.page).not.toBe(second.page);
    expect(browsers.state('project-1').tabs).toHaveLength(2);
  });

  it('keeps acting in the chat’s current tab until it asks for a new one', async () => {
    const { browsers } = start();
    const first = await browsers.tab(where);
    expect(await browsers.tab(where)).toBe(first);
    const second = await browsers.tab(where, { newTab: true });
    expect(second).not.toBe(first);
    expect(await browsers.tab(where)).toBe(second);
    expect(await browsers.tab(where, { tabId: first.id })).toBe(first);
    // Another chat's tab can't be named.
    await expect(
      browsers.tab({ ...where, sessionId: 'chat-2' }, { tabId: first.id }),
    ).rejects.toThrow('No such tab');
  });

  it('says Chrome is missing when there is none to run', async () => {
    const { browsers } = start({ executable: undefined });
    await expect(browsers.tab(where)).rejects.toBeInstanceOf(ChromeMissing);
  });

  it('gives a popup to the chat whose tab opened it, as its current tab', async () => {
    const { browsers, launched } = start();
    const opener = await browsers.tab(where);
    // Another chat acted since: the popup is still the opener's.
    const other = await browsers.tab({ ...where, sessionId: 'chat-2', taskId: 'task-2' });
    const popup = launched[0]?.popup(pageOf(opener.page), 'https://pay.example/');
    expect(browsers.current(where.sessionId)?.page).toBe(popup);
    expect(browsers.current('chat-2')).toBe(other);
    expect(browsers.state('project-1').tabs.map((tab) => tab.url)).toContain(
      'https://pay.example/',
    );
  });

  it('lets the user work in a popup of a tab handed to them, without ending the handover', async () => {
    const { browsers, launched, handoversDone } = start();
    const tab = await browsers.tab(where);
    await tab.page.goto('https://shop.example/sign-in');
    browsers.handOver(tab.id, 'approval-1');
    const popup = launched[0]?.popup(pageOf(tab.page), 'https://accounts.example/');
    const opened = browsers.current(where.sessionId);
    expect(opened?.page).toBe(popup);
    expect(opened?.handover).toEqual({ approvalId: 'approval-1', from: null });
    pageOf(opened?.page as Page).navigate('https://accounts.example/password');
    await opened?.page.close();
    expect(handoversDone).toEqual([]);
    pageOf(tab.page).navigate('https://shop.example/account');
    expect(handoversDone).toEqual(['approval-1']);
  });

  it('ends a handover when the page moves on, but not for a jump within the page', async () => {
    const { browsers, handoversDone } = start();
    const tab = await browsers.tab(where);
    await tab.page.goto('https://shop.example/sign-in');
    browsers.handOver(tab.id, 'approval-1');
    expect(browsers.state('project-1').tabs[0]?.handoverId).toBe('approval-1');
    pageOf(tab.page).navigate('https://shop.example/sign-in#password');
    expect(handoversDone).toEqual([]);
    pageOf(tab.page).navigate('https://shop.example/account');
    expect(handoversDone).toEqual(['approval-1']);
    browsers.handBack('approval-1');
    expect(browsers.state('project-1').tabs[0]?.handoverId).toBeNull();
  });

  it('ends a handover whose tab is gone', async () => {
    const { browsers, handoversDone } = start();
    const tab = await browsers.tab(where);
    browsers.handOver(tab.id, 'approval-1');
    await tab.page.close();
    expect(handoversDone).toEqual(['approval-1']);
    browsers.handOver('no-such-tab', 'approval-2');
    await Promise.resolve();
    expect(handoversDone).toEqual(['approval-1', 'approval-2']);
  });

  it('takes the user’s input only in a tab handed to them', async () => {
    const { browsers } = start();
    const tab = await browsers.tab(where);
    await expect(browsers.input(tab, { type: 'text', text: 'hunter2' })).rejects.toThrow(
      'The agent has this tab',
    );
  });

  it('keeps a chat’s tabs when its reply ends, so the next one goes on in them', async () => {
    const { browsers, launched } = start();
    const tab = await browsers.tab(where);
    await browsers.taskEnded(reply);
    expect(await browsers.tab({ ...where, taskId: 'task-2' })).toBe(tab);
    expect(launched).toHaveLength(1);
  });

  it('closes the tabs of a task without a chat when it ends, except one the user has', async () => {
    const { browsers } = start();
    const job = { ...where, sessionId: 'job', taskId: 'job' };
    const kept = await browsers.tab(job);
    await browsers.tab(job, { newTab: true });
    browsers.handOver(kept.id, 'approval-1');
    await browsers.taskEnded({ id: 'job', sessionId: null });
    expect(browsers.tabsOf('job')?.tabs).toEqual([kept]);
  });

  it('closes a chat’s tabs an hour after something last happened in it', async () => {
    const { browsers, launched, later } = start();
    await browsers.tab(where);
    await browsers.tab({ ...where, sessionId: 'chat-2', taskId: 'task-2' });
    await later(30 * MINUTE);
    browsers.touch('chat-2');
    await later(29 * MINUTE);
    expect(browsers.tabsOf('chat-1')?.tabs).toHaveLength(1);
    await later(MINUTE);
    expect(browsers.tabsOf('chat-1')).toBeUndefined();
    expect(browsers.tabsOf('chat-2')?.tabs).toHaveLength(1);
    // Chrome goes with the last tabs.
    await later(30 * MINUTE);
    expect(browsers.tabsOf('chat-2')).toBeUndefined();
    expect(launched[0]?.closed).toBe(true);
  });

  it('keeps the tabs of a chat at work, for an hour from when the work ends', async () => {
    const { browsers, working, later } = start();
    await browsers.tab(where);
    working.add('chat-1');
    await later(3 * 60 * MINUTE);
    expect(browsers.tabsOf('chat-1')?.tabs).toHaveLength(1);
    working.delete('chat-1');
    await browsers.taskEnded(reply);
    await later(59 * MINUTE);
    expect(browsers.tabsOf('chat-1')?.tabs).toHaveLength(1);
    await later(MINUTE);
    expect(browsers.tabsOf('chat-1')).toBeUndefined();
  });

  it('keeps tabs when a message comes just as their hour is up', async () => {
    const { browsers, whenAsked, later } = start();
    await browsers.tab(where);
    whenAsked(() => browsers.touch('chat-1'));
    await later(60 * MINUTE);
    expect(browsers.tabsOf('chat-1')?.tabs).toHaveLength(1);
  });

  it('never closes a tab the user was handed for being left', async () => {
    const { browsers, later } = start();
    const tab = await browsers.tab(where);
    browsers.handOver(tab.id, 'approval-1');
    await later(24 * 60 * MINUTE);
    expect(browsers.tabsOf('chat-1')?.tabs).toEqual([tab]);
  });

  it('keeps Chrome, and logins that last as long as it runs, an hour after its last tab', async () => {
    const { browsers, launched, later } = start();
    await browsers.closeTab(await browsers.tab(where));
    await later(59 * MINUTE);
    expect(launched[0]?.closed).toBe(false);
    await later(MINUTE);
    expect(launched[0]?.closed).toBe(true);
  });

  it('counts the user going to another page in a window, not a refresh, as activity', async () => {
    const { browsers, launched, later } = start();
    await browsers.tab(where);
    await browsers.popOut('project-1');
    const page = pageOf(browsers.current('chat-1')?.page as Page);
    await later(50 * MINUTE);
    page.navigate('https://shop.example/');
    await later(50 * MINUTE);
    page.navigate('https://shop.example/');
    expect(browsers.tabsOf('chat-1')?.tabs).toHaveLength(1);
    // A tab the user opened keeps Chrome, not the chat's tab.
    const own = await launched[1]?.newPage();
    own?.navigate('https://news.example/');
    await later(10 * MINUTE);
    expect(browsers.tabsOf('chat-1')).toBeUndefined();
    expect(launched[1]?.closed).toBe(false);
    await later(50 * MINUTE);
    expect(launched[1]?.closed).toBe(true);
  });

  it('starts the hour again when the user pops the browser out, or brings it back', async () => {
    const { browsers, later } = start();
    await browsers.tab(where);
    await later(59 * MINUTE);
    await browsers.popOut('project-1');
    await later(59 * MINUTE);
    await browsers.bringBack('project-1');
    await later(59 * MINUTE);
    expect(browsers.tabsOf('chat-1')?.tabs).toHaveLength(1);
    await later(MINUTE);
    expect(browsers.tabsOf('chat-1')).toBeUndefined();
  });

  it('keeps a window open for an hour, however long ago the browser was last used', async () => {
    const { browsers, launched, later } = start();
    await browsers.closeTab(await browsers.tab(where));
    await later(3 * 60 * MINUTE);
    expect(launched[0]?.closed).toBe(true);
    await browsers.popOut('project-1');
    await later(59 * MINUTE);
    expect(launched[1]?.closed).toBe(false);
    await later(MINUTE);
    expect(launched[1]?.closed).toBe(true);
  });

  it('doesn’t let a hidden page that moves on by itself keep its tab open', async () => {
    const { browsers, later } = start();
    const tab = await browsers.tab(where);
    await later(50 * MINUTE);
    pageOf(tab.page).navigate('https://news.example/2');
    await later(10 * MINUTE);
    expect(browsers.tabsOf('chat-1')).toBeUndefined();
  });

  it('says when a tab is closed, not when it only restarts', async () => {
    const { browsers, tabsClosed } = start();
    const first = await browsers.tab(where);
    const second = await browsers.tab(where, { newTab: true });
    await browsers.popOut('project-1');
    expect(tabsClosed).toEqual([]);
    await browsers.closeTabs((tab) => tab.id === first.id);
    expect(tabsClosed).toEqual([first.id]);
    await browsers.stop('project-1');
    expect(tabsClosed).toEqual([first.id, second.id]);
  });

  it('ends handovers and lets go of tabs when the browser can’t pop out', async () => {
    const { browsers, handoversDone, tabsClosed } = start({
      onLaunch: (window) => {
        if (window) throw new Error('Chrome quit');
      },
    });
    const tab = await browsers.tab(where);
    browsers.handOver(tab.id, 'approval-1');
    await expect(browsers.popOut('project-1')).rejects.toThrow('Chrome quit');
    expect(handoversDone).toEqual(['approval-1']);
    expect(tabsClosed).toEqual([tab.id]);
    expect(browsers.state('project-1')).toMatchObject({ state: 'closed', tabs: [] });
  });

  it('lets go of the tabs that didn’t come back when the window closes as it opens', async () => {
    const { browsers, launched, handoversDone, tabsClosed } = start({
      onLaunch: (window) => {
        if (!window) return;
        // Launched right after this. Its first tab uses the blank page, the second a new one.
        queueMicrotask(() => {
          const shown = launched[1];
          if (!shown) return;
          shown.newPage = async () => {
            await shown.close();
            throw new Error('Chrome quit');
          };
        });
      },
    });
    const first = await browsers.tab(where);
    const second = await browsers.tab(where, { newTab: true });
    // One comes back before the window closes, the other doesn't.
    browsers.handOver(first.id, 'approval-1');
    browsers.handOver(second.id, 'approval-2');
    await expect(browsers.popOut('project-1')).rejects.toThrow('Chrome quit');
    expect(handoversDone).toEqual(['approval-1', 'approval-2']);
    expect(tabsClosed).toEqual([first.id, second.id]);
    expect(browsers.state('project-1')).toMatchObject({ state: 'closed', tabs: [] });
  });

  it('goes on in the tab that came back when another one couldn’t', async () => {
    const { browsers, launched, tabsClosed } = start({
      onLaunch: (window) => {
        if (!window) return;
        queueMicrotask(() => {
          if (!launched[1]) return;
          launched[1].newPage = async () => {
            throw new Error('Page closed');
          };
        });
      },
    });
    const first = await browsers.tab(where);
    const second = await browsers.tab(where, { newTab: true });
    await expect(browsers.popOut('project-1')).rejects.toThrow('Page closed');
    expect(tabsClosed).toEqual([second.id]);
    expect((await browsers.tab(where, { mustExist: true })).id).toBe(first.id);
  });

  it('isn’t open when its window closed before the first tab was back', async () => {
    const { browsers, launched, released } = start({
      onLaunch: (window) => {
        if (!window) return;
        queueMicrotask(() => {
          const shown = launched[1];
          // Closed while the session cookies are put back.
          if (shown) shown.addCookies = () => shown.close();
        });
      },
    });
    await browsers.tab(where);
    launched[0]?.jar.push(cookie);
    await expect(browsers.popOut('project-1')).rejects.toThrow('The browser closed');
    expect(browsers.state('project-1')).toMatchObject({ state: 'closed', tabs: [] });
    expect(released).toEqual(['/chrome', '/chrome']);
    // The next task starts it again.
    await browsers.tab({ ...where, taskId: 'task-2' });
    expect(launched).toHaveLength(3);
  });

  it('tells an agent waiting for a restart that failed that the browser closed', async () => {
    const { browsers } = start({
      onLaunch: (window) => {
        if (window) throw new Error('Chrome quit');
      },
    });
    await browsers.tab(where);
    const popping = browsers.popOut('project-1');
    const next = browsers.tab(where, { mustExist: true });
    await expect(popping).rejects.toThrow('Chrome quit');
    await expect(next).rejects.toThrow('The browser closed');
  });

  it('knows a tab that is coming back from one that closed', async () => {
    let whileStarting = () => {};
    const { browsers } = start({ onLaunch: () => whileStarting() });
    const tab = await browsers.tab(where);
    let isOpen: Promise<boolean> | undefined;
    whileStarting = () => {
      expect(browsers.find(tab.id)).toBeUndefined();
      isOpen = browsers.isOpen('project-1', tab.id);
    };
    await browsers.popOut('project-1');
    expect(await isOpen).toBe(true);
    whileStarting = () => {
      isOpen = browsers.isOpen('project-1', tab.id);
      throw new Error('Chrome quit');
    };
    await expect(browsers.bringBack('project-1')).rejects.toThrow('Chrome quit');
    expect(await isOpen).toBe(false);
  });

  it('waits for a second restart asked for during the first', async () => {
    let whileStarting = () => {};
    const { browsers, launched } = start({ onLaunch: () => whileStarting() });
    const tab = await browsers.tab(where);
    const waiting: Promise<unknown>[] = [];
    whileStarting = () => {
      whileStarting = () => {};
      waiting.push(browsers.tab(where, { mustExist: true }));
      waiting.push(browsers.bringBack('project-1'));
    };
    await browsers.popOut('project-1');
    const [next] = await Promise.all(waiting);
    expect(launched).toHaveLength(3);
    expect(next).toBe(browsers.find(tab.id));
  });

  it('keeps a tab that comes back just as its hour is found to be up', async () => {
    let answer = (_isWorking: boolean) => {};
    const { browsers, later } = start({
      isWorking: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
      // The check hears that nothing works in the chat at the moment its tab is back.
      onState: ({ state, tabs }) => {
        if (state === 'window' && tabs.length > 0) answer(false);
      },
    });
    await browsers.tab(where);
    await later(60 * MINUTE);
    await browsers.popOut('project-1');
    expect(browsers.tabsOf('chat-1')?.tabs).toHaveLength(1);
  });

  it('counts what happens in a chat while the browser restarts', async () => {
    let whileStarting = () => {};
    const { browsers, later } = start({ onLaunch: () => whileStarting() });
    await browsers.tab(where);
    await browsers.popOut('project-1');
    await later(59 * MINUTE);
    whileStarting = () => {
      expect(browsers.state('project-1')).toMatchObject({ state: 'reopening', tabs: [] });
      browsers.touch('chat-1');
    };
    await browsers.bringBack('project-1');
    await later(59 * MINUTE);
    expect(browsers.tabsOf('chat-1')?.tabs).toHaveLength(1);
    await later(MINUTE);
    expect(browsers.tabsOf('chat-1')).toBeUndefined();
  });

  it('closes a tab the user closed while the browser was popping out', async () => {
    const { browsers } = start();
    const first = await browsers.tab(where);
    const second = await browsers.tab(where, { newTab: true });
    const popping = browsers.popOut('project-1');
    await browsers.closeTabs((tab) => tab.id === first.id);
    await popping;
    expect(browsers.state('project-1').tabs.map((tab) => tab.id)).toEqual([second.id]);
  });

  it('waits for a browser popping out, rather than starting another', async () => {
    const { browsers, launched } = start();
    const tab = await browsers.tab(where);
    const popping = browsers.popOut('project-1');
    const next = await browsers.tab({ ...where, taskId: 'task-2' }, { mustExist: true });
    await popping;
    expect(next.id).toBe(tab.id);
    expect(launched).toHaveLength(2);
  });

  it('goes on in the page left when a popup, or the tab in use, closes', async () => {
    const { browsers, launched } = start();
    const tab = await browsers.tab(where);
    const popup = launched[0]?.popup(pageOf(tab.page), 'https://accounts.example/');
    expect(browsers.current('chat-1')?.page).toBe(popup);
    await popup?.close();
    expect(await browsers.tab(where)).toBe(tab);
  });

  it('starts no Chrome only to say that there is no page', async () => {
    const { browsers, launched } = start();
    await expect(browsers.tab(where, { mustExist: true })).rejects.toThrow('no page to act on');
    expect(launched).toEqual([]);
    // Nor in the project a chat moved to, while its page is still open in the old one.
    await browsers.tab(where);
    await expect(
      browsers.tab({ ...where, projectId: 'project-2' }, { mustExist: true }),
    ).rejects.toThrow('no page to act on');
    expect(launched).toHaveLength(1);
  });

  it('carries session cookies through popping out and back, but not past a Stop', async () => {
    const { browsers, launched } = start();
    await browsers.tab(where);
    const kept = { ...cookie, name: 'kept', expires: 2_000_000_000 };
    // One Chrome refuses doesn't take the others with it.
    launched[0]?.jar.push({ ...cookie, name: 'refused' }, cookie, kept);
    await browsers.popOut('project-1');
    // Chrome keeps the others itself.
    expect(launched[1]?.jar).toEqual([cookie]);
    await browsers.bringBack('project-1');
    expect(launched[2]?.jar).toEqual([cookie]);
    await browsers.stop('project-1');
    await browsers.tab({ ...where, taskId: 'task-2' });
    expect(launched[3]?.jar).toEqual([]);
  });

  it('stops a project’s browser: its tasks don’t reopen it, later ones may', async () => {
    const { browsers, launched, handoversDone } = start();
    const tab = await browsers.tab(where);
    browsers.handOver(tab.id, 'approval-1');
    await browsers.stop('project-1');
    expect(launched[0]?.closed).toBe(true);
    expect(browsers.state('project-1').state).toBe('closed');
    expect(handoversDone).toEqual(['approval-1']);
    await expect(browsers.tab(where)).rejects.toBeInstanceOf(BrowserStopped);
    await browsers.tab({ ...where, taskId: 'task-2' });
    expect(launched).toHaveLength(2);
    // The next reply in the chat may use it again.
    await browsers.taskEnded(reply);
    await browsers.tab(where);
  });

  it('stops a browser still starting: it doesn’t come up, and its task doesn’t go on', async () => {
    let launched = () => {};
    const { browsers, launched: contexts } = start({
      launching: new Promise((resolve) => {
        launched = resolve;
      }),
    });
    const opening = browsers.tab(where);
    await Promise.resolve();
    const stopped = browsers.stop('project-1');
    launched();
    await expect(opening).rejects.toBeInstanceOf(BrowserStopped);
    await stopped;
    expect(contexts[0]?.closed).toBe(true);
    expect(browsers.state('project-1').state).toBe('closed');
  });

  it('pops out once when asked twice at once', async () => {
    const { browsers, launched } = start();
    await browsers.tab(where);
    await Promise.all([browsers.popOut('project-1'), browsers.popOut('project-1')]);
    expect(launched).toHaveLength(2);
    expect(launched[0]?.closed).toBe(true);
    expect(browsers.state('project-1').state).toBe('window');
  });

  it('stops a browser popping out: it doesn’t come back in a window', async () => {
    const { browsers, launched } = start();
    await browsers.tab(where);
    const popping = browsers.popOut('project-1');
    await browsers.stop('project-1');
    await popping;
    expect(launched).toHaveLength(2);
    expect(launched[1]?.closed).toBe(true);
    expect(browsers.state('project-1').state).toBe('closed');
  });

  it('opens no tab for a task that ended while Chrome was starting', async () => {
    let launched = () => {};
    const { browsers } = start({
      launching: new Promise((resolve) => {
        launched = resolve;
      }),
    });
    const opening = browsers.tab(where);
    await browsers.taskEnded(reply);
    launched();
    await expect(opening).rejects.toThrow('task ended');
    expect(browsers.state('project-1').tabs).toEqual([]);
  });

  it('ends at once a second handover of a tab the user already has', async () => {
    const { browsers, handoversDone } = start();
    const tab = await browsers.tab(where);
    browsers.handOver(tab.id, 'approval-1');
    browsers.handOver(tab.id, 'approval-2');
    await Promise.resolve();
    expect(handoversDone).toEqual(['approval-2']);
    expect(browsers.find(tab.id)?.handover?.approvalId).toBe('approval-1');
  });

  it('lists the projects whose browser runs, for the menu bar', async () => {
    const { browsers } = start();
    await browsers.tab(where);
    await browsers.tab({ ...where, projectId: 'project-2' });
    expect(browsers.running().sort()).toEqual(['project-1', 'project-2']);
    await browsers.stopAll();
    expect(browsers.running()).toEqual([]);
  });

  it('pops out into a window and back, keeping tab ids and handovers', async () => {
    const { browsers, launched, states, handoversDone } = start();
    const tab = await browsers.tab(where);
    await tab.page.goto('https://shop.example/sign-in');
    browsers.handOver(tab.id, 'approval-1');
    await browsers.popOut('project-1');
    expect(launched).toHaveLength(2);
    expect(launched[1]?.options.window).toBe(true);
    expect(states.some((state) => state.state === 'reopening')).toBe(true);
    expect(browsers.state('project-1')).toMatchObject({
      state: 'window',
      tabs: [{ id: tab.id, handoverId: 'approval-1' }],
    });
    // Reloading the page it was on isn't moving on.
    const reopened = browsers.find(tab.id);
    expect(reopened?.page.url()).toBe('https://shop.example/sign-in');
    expect(handoversDone).toEqual([]);
    await browsers.bringBack('project-1');
    expect(launched[2]?.options.window).toBe(false);
    expect(browsers.state('project-1').state).toBe('running');
  });

  it('removes a deleted project’s profile with its logins', async () => {
    const { browsers, launched } = start();
    await browsers.tab(where);
    const profile = launched[0]?.options.profile ?? '';
    expect(existsSync(profile)).toBe(true);
    await browsers.removeProfile('project-1');
    expect(launched[0]?.closed).toBe(true);
    expect(existsSync(profile)).toBe(false);
  });

  it('lets go of its Chrome once it has quit, or restarts with another', async () => {
    const { browsers, released } = start();
    await browsers.tab(where);
    await browsers.popOut('project-1');
    expect(released).toEqual(['/chrome']);
    await browsers.stop('project-1');
    expect(released).toEqual(['/chrome', '/chrome']);
  });
});

describe('movedOn', () => {
  it('ignores the part after #', () => {
    expect(movedOn('https://a.example/x', 'https://a.example/x#step-2')).toBe(false);
    expect(movedOn('https://a.example/x', 'https://a.example/y')).toBe(true);
  });
});
