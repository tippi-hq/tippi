import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Approval, BrowsersLine } from '@tippi/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadsIn } from '../src/browser/setup.js';
import { Approvals } from '../src/chat/approvals.js';
import { deleteChat } from '../src/chat/delete-chat.js';
import { systemClock } from '../src/clock.js';
import { loadConfig } from '../src/config.js';
import { transaction } from '../src/db/transaction.js';
import { Engine } from '../src/engine.js';
import { EngineEvents } from '../src/events.js';
import { memoryKeychain } from '../src/secrets/keychain.js';
import { fakeEmbedder } from './fake-embedder.js';

vi.mock('../src/browser/launch.js', async () => {
  const { fakeLaunch } = await import('./fake-chrome.js');
  return { launchChrome: fakeLaunch().launch };
});

/** The browser wired into a real engine: approvals, tasks and the menu bar line (TP-301). */
describe('the agents’ browser in the engine', () => {
  let engine: Engine;

  beforeEach(async () => {
    const home = mkdtempSync(join(tmpdir(), 'tippi-browser-'));
    engine = await Engine.open(loadConfig({ TIPPI_HOME: home, HOME: home }), {
      keychain: memoryKeychain(),
      embedder: fakeEmbedder().embedder,
    });
  });

  afterEach(async () => {
    await engine.stop();
  });

  /** A handover card; `approvals` other than the engine's add it without the browser hearing. */
  const handover = async (tabId: string, approvals = engine.approvals): Promise<Approval> => {
    const { session, agent } = await engine.agents.hire(engine.tenantId, {
      roleId: 'content-writer',
    });
    return transaction(engine.db, (tx) =>
      approvals.add(tx, {
        tenantId: engine.tenantId,
        sessionId: session.id,
        taskId: 'task-1',
        agentId: agent.id,
        actionKey: `handover-${tabId}`,
        action: {
          tool: 'browser_hand_over',
          actionType: 'browser.hand_over',
          label: 'Sign in to shop.example',
          input: { reason: 'sign-in' },
          covers: [],
          refusedBy: [],
          once: true,
          always: 'chat',
          handover: { reason: 'sign-in', site: 'shop.example', tabId },
        },
      }),
    );
  };

  /** A chat with a page open, by a task that is still going. */
  const browsing = async () => {
    vi.spyOn(engine.browser.chrome, 'executable').mockResolvedValue('/chrome');
    const { session } = await engine.agents.hire(engine.tenantId, { roleId: 'content-writer' });
    const context = {
      tenantId: engine.tenantId,
      agentId: session.agentId,
      taskId: 'task-1',
      projectId: session.projectId,
      sessionId: session.id,
      callId: 'call-1',
      signal: new AbortController().signal,
    };
    const run = (name: string, input: unknown) =>
      engine.browser.tools.find((tool) => tool.name === name)?.run(input, context);
    await run('browser_open', { url: 'https://shop.example/' });
    return { session, run, tabs: () => engine.browser.browsers.tabsOf(session.id)?.tabs ?? [] };
  };

  const statusOf = async (approval: Approval) =>
    (await engine.approvals.get(engine.tenantId, approval.id))?.status;

  it('ends at once a handover whose tab is gone', async () => {
    const asked = await handover('no-such-tab');
    await expect.poll(() => statusOf(asked)).toBe('approved');
  });

  it('ends on start the handovers the last run left waiting', async () => {
    const quiet = new Approvals(engine.db, systemClock, new EngineEvents(), engine.tasks);
    const asked = await handover('tab-1', quiet);
    expect(await statusOf(asked)).toBe('pending');
    await engine.browser.start();
    await expect.poll(() => statusOf(asked)).toBe('approved');
  });

  it('closes a chat’s tabs when it is deleted', async () => {
    const { session, tabs } = await browsing();
    expect(tabs()).toHaveLength(1);
    await deleteChat(engine, engine.tenantId, session.id);
    await expect.poll(tabs).toEqual([]);
  });

  it('closes a chat’s tabs when it moves to another project, not when it is archived', async () => {
    const { session, tabs } = await browsing();
    const { tenantId } = engine;
    await engine.chat.updateSession(tenantId, session.id, { archived: true });
    await engine.chat.updateSession(tenantId, session.id, { archived: false });
    expect(tabs()).toHaveLength(1);
    const other = await engine.projects.create(tenantId, { name: 'Launch' });
    await engine.lifecycle.moveChat(tenantId, session.id, other.id);
    await expect.poll(tabs).toEqual([]);
  });

  it('counts a message in the chat as activity', async () => {
    const { session } = await browsing();
    const touch = vi.spyOn(engine.browser.browsers, 'touch');
    await transaction(engine.db, (tx) =>
      engine.chat.insertMessage(tx, {
        tenantId: engine.tenantId,
        sessionId: session.id,
        author: 'user',
        agentId: null,
        taskId: null,
        replyTo: null,
        content: 'And the blue one?',
        attachments: [],
        status: 'complete',
      }),
    );
    expect(touch).toHaveBeenCalledWith(session.id);
  });

  it('keeps the copy of a file to upload until the tabs close, for a later reply to send', async () => {
    const { session, run, tabs } = await browsing();
    await engine.files.write(session.projectId, 'cv.pdf', Buffer.from('cv'));
    await run('browser_upload', { ref: 'e1', element: 'CV', paths: ['cv.pdf'] });
    const copies = join(engine.config.home, 'browser', 'uploads', session.id);
    await engine.browser.browsers.taskEnded({ id: 'task-1', sessionId: session.id });
    expect(existsSync(copies)).toBe(true);
    const [tab] = tabs();
    if (!tab) throw new Error('no tab');
    await engine.browser.browsers.closeTab(tab);
    await expect.poll(() => existsSync(copies)).toBe(false);
  });

  it('tells the menu bar which browsers run', async () => {
    const lines: BrowsersLine[] = [];
    engine.browser.toShell((line) => lines.push(line));
    engine.events.emit({
      tenantId: engine.tenantId,
      event: { type: 'browser', browser: { projectId: 'p', state: 'closed', tabs: [] } },
    });
    await expect.poll(() => lines).toEqual([{ event: 'browsers', projects: [] }]);
  });
});

describe('downloadsIn', () => {
  it('saves into the project’s own Downloads, never through a link that leads out', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tippi-project-'));
    expect(await downloadsIn(root)).toBe(join(realpathSync(root), 'Downloads'));

    const linked = mkdtempSync(join(tmpdir(), 'tippi-project-'));
    const outside = mkdtempSync(join(tmpdir(), 'tippi-outside-'));
    mkdirSync(join(outside, 'ssh'));
    symlinkSync(join(outside, 'ssh'), join(linked, 'Downloads'));
    await expect(downloadsIn(linked)).rejects.toThrow('leads outside');
  });
});
