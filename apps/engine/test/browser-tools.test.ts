import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Browsers } from '../src/browser/browsers.js';
import { ChromeCancelled } from '../src/browser/chrome.js';
import { browserTools, within } from '../src/browser/tools.js';
import type { EngineTool, ToolContext } from '../src/tools/tool.js';
import { type FakePage, fakeLaunch } from './fake-chrome.js';

const context: ToolContext = {
  tenantId: 'tenant',
  agentId: 'agent',
  taskId: 'task-1',
  projectId: 'project-1',
  sessionId: 'chat-1',
  callId: 'call-1',
  signal: new AbortController().signal,
};

function setup(
  options: {
    chrome?: 'present' | 'missing' | 'cancelled';
    downloading?: Promise<void>;
    asks?: boolean;
  } = {},
) {
  let present = options.chrome !== 'missing' && options.chrome !== 'cancelled';
  const announced: string[] = [];
  const { launch, launched } = fakeLaunch();
  const browsers = new Browsers({
    chrome: {
      release: async () => undefined,
      executable: async () => (present ? '/chrome' : undefined),
    },
    launch,
    profiles: mkdtempSync(join(tmpdir(), 'tippi-profiles-')),
    downloads: async () => mkdtempSync(join(tmpdir(), 'tippi-downloads-')),
    clock: { now: () => 1_000 },
    onState: () => {},
    onHandoverDone: () => {},
    onTabClosed: () => {},
    isWorking: async () => false,
  });
  const tools = browserTools({
    browsers,
    chrome: {
      download: async () => {
        if (options.chrome === 'cancelled') throw new ChromeCancelled();
        await options.downloading;
        present = true;
        return '160.0.0.0';
      },
    },
    ...(options.asks && { toInstall: async () => (present ? undefined : ('chrome' as const)) }),
    announceDownload: async (each) => void announced.push(each.taskId),
    uploadable: async (_where, path) => `/project/${path}`,
  });
  const tool = (name: string): EngineTool => {
    const found = tools.find((each) => each.name === name);
    if (!found) throw new Error(`no ${name}`);
    return found;
  };
  const run = (name: string, input: unknown, as = context) => tool(name).run(input, as);
  const page = (index = 0) => launched[0]?.pages()[index] as unknown as FakePage;
  return { browsers, tool, run, page, announced, launched };
}

describe('browser tools', () => {
  const opened: Browsers[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((browsers) => browsers.close()));
  });
  const start = (options?: Parameters<typeof setup>[0]) => {
    const made = setup(options);
    opened.push(made.browsers);
    return made;
  };

  it('opens web pages only, never a file on this Mac', () => {
    const { tool } = start();
    const url = (value: string) => tool('browser_open').input.safeParse({ url: value }).success;
    expect(url('https://shop.example/')).toBe(true);
    expect(url('http://localhost:3000/')).toBe(true);
    expect(url('file:///Users/me/.ssh/id_ed25519')).toBe(false);
    expect(url('chrome://settings')).toBe(false);
  });

  it('journals every step that changes a page, and pins it to the tab it was asked about', async () => {
    const { run, tool, browsers } = start();
    const acting = ['browser_click', 'browser_type', 'browser_press', 'browser_select'];
    for (const name of [...acting, 'browser_upload']) expect(tool(name).actsOutside).toBe(true);
    for (const name of ['browser_open', 'browser_snapshot', 'browser_scroll']) {
      expect(tool(name).actsOutside).toBeUndefined();
    }
    await run('browser_open', { url: 'https://shop.example/basket' });
    const asked = { ref: 'e1', element: 'Place order', irreversible: true };
    const pinned = await tool('browser_click').askFirst?.pin?.(asked, context);
    expect(pinned).toEqual({ ...asked, tab: browsers.current('chat-1')?.id });
  });

  it('opens a page and returns it as a snapshot to act on', async () => {
    const { run } = start();
    expect(await run('browser_open', { url: 'https://shop.example/paper' })).toEqual({
      tab: expect.any(String),
      url: 'https://shop.example/paper',
      title: 'Title of https://shop.example/paper',
      page: '- button "Buy now" [ref=e1]',
    });
  });

  it('downloads Chrome first when the Mac has none, telling the chat once', async () => {
    const { run, announced } = start({ chrome: 'missing' });
    await run('browser_open', { url: 'https://shop.example/' });
    expect(announced).toEqual(['task-1']);
  });

  it('doesn’t open the browser for a task stopped while Chrome downloads', async () => {
    let downloaded = () => {};
    const downloading = new Promise<void>((resolve) => {
      downloaded = resolve;
    });
    const { run, launched } = start({ chrome: 'missing', downloading });
    const stop = new AbortController();
    const opening = run(
      'browser_open',
      { url: 'https://shop.example/' },
      {
        ...context,
        signal: stop.signal,
      },
    );
    await Promise.resolve();
    stop.abort(new Error('Stopped'));
    await expect(opening).rejects.toThrow('Stopped');
    downloaded();
    await downloading;
    expect(launched).toEqual([]);
  });

  it('installs Chrome only through the call that asks the user, where it is installed', async () => {
    const { tool, run, announced } = start({ chrome: 'missing', asks: true });
    await expect(run('browser_snapshot', {})).rejects.toThrow('Use browser_open');
    expect(announced).toEqual([]);
    expect(await tool('browser_open').askFirst?.install?.()).toBe('chrome');
    // The gate asked, and the user clicked.
    await run('browser_open', { url: 'https://shop.example/' });
    expect(announced).toEqual(['task-1']);
    expect(await tool('browser_open').askFirst?.install?.()).toBeUndefined();
    // Where a copy is downloaded for tippi alone, nothing asks.
    expect(start().tool('browser_open').askFirst).toBeUndefined();
  });

  it('tells the agent when the user cancelled the Chrome download', async () => {
    const { run } = start({ chrome: 'cancelled' });
    await expect(run('browser_open', { url: 'https://shop.example/' })).rejects.toThrow(
      'cancelled the Chrome download',
    );
  });

  it('works only inside a project', async () => {
    const { run } = start();
    await expect(
      run('browser_open', { url: 'https://shop.example/' }, { ...context, projectId: null }),
    ).rejects.toThrow('only inside a project');
  });

  it('acts on elements by their ref, and leaves a tab the user has alone', async () => {
    const { run, page, browsers } = start();
    const opened = await run('browser_open', { url: 'https://shop.example/' });
    await run('browser_click', { ref: 'e1', element: 'Buy now button' });
    await run('browser_type', { ref: 'e2', element: 'Search', text: 'paper', submit: true });
    expect(page().actions).toEqual([
      { action: 'click', ref: 'e1', value: { timeout: 15_000 } },
      { action: 'fill', ref: 'e2', value: 'paper' },
      { action: 'press', ref: 'e2', value: 'Enter' },
    ]);
    const tabId = (opened as { tab: string }).tab;
    browsers.handOver(tabId, 'approval-1');
    await expect(run('browser_click', { ref: 'e1', element: 'Buy now button' })).rejects.toThrow(
      'The user has this tab',
    );
    expect(page().actions).toHaveLength(3);
  });

  it('asks about an irreversible step for the site the tab is really on', async () => {
    const { run, tool } = start();
    await run('browser_open', { url: 'https://shop.example/basket' });
    const askFirst = tool('browser_click').askFirst;
    const input = { ref: 'e1', element: 'Place order', irreversible: true };
    expect(askFirst?.always).toBe('project');
    expect(askFirst?.inManual?.(input)).toBe(true);
    expect(askFirst?.inManual?.({ ...input, irreversible: false })).toBe(false);
    expect(await askFirst?.coversIn?.(input, context)).toEqual([
      { key: 'browser:shop.example', label: 'Irreversible actions on shop.example' },
    ]);
    expect(await askFirst?.describe?.(input, context)).toBe('Click “Place order” on shop.example');
  });

  it('hands a tab to the user, and reads it again once it is back', async () => {
    const { run, tool } = start();
    const opened = (await run('browser_open', { url: 'https://shop.example/sign-in' })) as {
      tab: string;
    };
    const askFirst = tool('browser_hand_over').askFirst;
    expect(askFirst?.once).toBe(true);
    expect(await askFirst?.describe?.({ reason: 'sign-in' }, context)).toBe(
      'Sign in to shop.example',
    );
    expect(await askFirst?.handover?.({ reason: 'code' }, context)).toEqual({
      reason: 'code',
      site: 'shop.example',
      tabId: opened.tab,
    });
    // Pinned to that tab: the agent opening another meanwhile doesn't change what it reads back.
    const pinned = await askFirst?.pin?.({ reason: 'sign-in' }, context);
    expect(pinned).toEqual({ reason: 'sign-in', tab: opened.tab });
    await run('browser_open', { url: 'https://news.example/', new_tab: true });
    expect(await run('browser_hand_over', pinned)).toMatchObject({
      note: 'The user is done: the tab is yours again.',
      url: 'https://shop.example/sign-in',
    });
  });

  it('says that a tab is gone, rather than acting on a blank page', async () => {
    const { run, browsers } = start();
    await run('browser_open', { url: 'https://shop.example/' });
    await browsers.closeTabs(() => true);
    await expect(run('browser_click', { ref: 'e1', element: 'Buy now' })).rejects.toThrow(
      'its tab was closed',
    );
    expect(await run('browser_tabs', {})).toEqual([]);
    await run('browser_open', { url: 'https://shop.example/' });
    expect(await run('browser_tabs', {})).toHaveLength(1);
  });

  it('asks about no irreversible step in a tab that is closed, or another chat’s', async () => {
    const { run, tool, browsers } = start();
    await run('browser_open', { url: 'https://shop.example/' });
    const askFirst = tool('browser_click').askFirst;
    const asked = { ref: 'e1', element: 'Place order', irreversible: true };
    const pinned = { ...asked, tab: browsers.current('chat-1')?.id };
    expect(await askFirst?.pin?.(asked, context)).toEqual(pinned);
    const elsewhere = { ...context, sessionId: 'chat-2', taskId: 'task-2' };
    await run('browser_open', { url: 'https://news.example/' }, elsewhere);
    await expect(askFirst?.pin?.(pinned, elsewhere)).rejects.toThrow('No such tab');
    await expect(askFirst?.describe?.(pinned, elsewhere)).rejects.toThrow('closed');
    // Closed while the card waited: what was approved isn't there any more.
    await browsers.closeTabs((tab) => tab.sessionId === 'chat-1');
    await expect(askFirst?.coversIn?.(pinned, context)).rejects.toThrow('closed');
    await expect(askFirst?.pin?.(asked, context)).rejects.toThrow('its tab was closed');
  });

  it('reports a click that closed its own tab as done', async () => {
    const { run, page } = start();
    await run('browser_open', { url: 'https://shop.example/' });
    const shop = page();
    const locator = shop.locator.bind(shop);
    shop.locator = (selector) => ({ ...locator(selector), click: () => shop.close() });
    expect(await run('browser_click', { ref: 'e1', element: 'Done' })).toEqual({
      note: 'The click closed the last tab.',
    });
  });

  it('won’t hand over a tab the user already has', async () => {
    const { run, tool, browsers } = start();
    const opened = (await run('browser_open', { url: 'https://shop.example/' })) as { tab: string };
    browsers.handOver(opened.tab, 'approval-1');
    await expect(
      tool('browser_hand_over').askFirst?.pin?.({ reason: 'code' }, context),
    ).rejects.toThrow('already has this tab');
  });

  it('returns a screenshot the model can look at', async () => {
    const { run } = start();
    await run('browser_open', { url: 'https://shop.example/' });
    expect(await run('browser_screenshot', {})).toEqual({
      screenshot: { mediaType: 'image/jpeg', data: Buffer.from('jpeg').toString('base64') },
    });
  });

  it('keeps each chat to its own tabs', async () => {
    const { run } = start();
    await run('browser_open', { url: 'https://shop.example/' });
    await run(
      'browser_open',
      { url: 'https://news.example/' },
      { ...context, sessionId: 'chat-2', taskId: 'task-2' },
    );
    expect(await run('browser_tabs', {})).toEqual([
      {
        tab: expect.any(String),
        url: 'https://shop.example/',
        title: 'Title of https://shop.example/',
      },
    ]);
  });
});

describe('within', () => {
  it('finds a file only inside the folder, following links to where they lead', async () => {
    const root = await realpath(mkdtempSync(join(tmpdir(), 'tippi-root-')));
    const outside = await realpath(mkdtempSync(join(tmpdir(), 'tippi-outside-')));
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs', 'logo.png'), 'png');
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    symlinkSync(join(outside, 'secret.txt'), join(root, 'docs', 'link.txt'));
    expect(await within(root, join(root, 'docs', 'logo.png'))).toBe(join(root, 'docs', 'logo.png'));
    expect(await within(root, join(root, 'docs', 'link.txt'))).toBeUndefined();
    expect(await within(root, join(outside, 'secret.txt'))).toBeUndefined();
    expect(await within(root, join(root, 'missing.txt'))).toBeUndefined();
  });
});
