import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserState } from '@tippi/protocol';
import type { Page } from 'patchright-core';
import { afterEach, describe, expect, it } from 'vitest';
import { type FakePage, fakeLaunch } from '../../test/fake-chrome.js';
import { BrowserStopped, Browsers, ChromeMissing, movedOn } from './browsers.js';

const where = { projectId: 'project-1', sessionId: 'chat-1', taskId: 'task-1' };

function setup(options: { executable?: string; launching?: Promise<void> } = {}) {
  let now = 1_000;
  const { launch, launched } = fakeLaunch();
  const states: BrowserState[] = [];
  const handoversDone: string[] = [];
  const released: string[] = [];
  const browsers = new Browsers({
    chrome: {
      executable: async () => ('executable' in options ? options.executable : '/chrome'),
      release: async (executable) => void released.push(executable),
    },
    launch: async (launchOptions) => {
      await options.launching;
      return launch(launchOptions);
    },
    profiles: mkdtempSync(join(tmpdir(), 'tippi-profiles-')),
    downloads: async () => mkdtempSync(join(tmpdir(), 'tippi-downloads-')),
    clock: { now: () => now },
    onState: (state) => states.push(state),
    onHandoverDone: (approvalId) => handoversDone.push(approvalId),
  });
  return {
    browsers,
    launched,
    states,
    handoversDone,
    released,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const pageOf = (page: Page) => page as unknown as FakePage;

describe('Browsers', () => {
  const opened: Browsers[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((browsers) => browsers.close()));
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

  it('closes a chat’s tabs when its task ends, except one the user still has', async () => {
    const { browsers } = start();
    const kept = await browsers.tab(where);
    await browsers.tab(where, { newTab: true });
    await browsers.tab({ ...where, sessionId: 'chat-2', taskId: 'task-2' });
    browsers.handOver(kept.id, 'approval-1');
    await browsers.taskEnded('task-1', 'chat-1');
    expect(browsers.tabsOf('chat-1')?.tabs).toEqual([kept]);
    expect(browsers.tabsOf('chat-2')?.tabs).toHaveLength(1);
  });

  it('keeps a chat’s tabs while another of its tasks still uses them', async () => {
    const { browsers } = start();
    await browsers.tab(where);
    await browsers.tab({ ...where, taskId: 'task-2' });
    await browsers.taskEnded('task-2', 'chat-1');
    expect(browsers.tabsOf('chat-1')?.tabs).toHaveLength(1);
    // Ended without its chat's reply, it closes nothing either.
    await browsers.taskEnded('task-1', undefined);
    expect(browsers.tabsOf('chat-1')?.tabs).toHaveLength(1);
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
    await browsers.taskEnded('task-1', 'chat-1');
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
    await browsers.taskEnded(where.taskId, where.sessionId);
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
