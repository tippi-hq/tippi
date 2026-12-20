import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Approval, BrowsersLine } from '@tippi/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { downloadsIn, replyEndedBy } from '../src/browser/setup.js';
import { Approvals } from '../src/chat/approvals.js';
import { systemClock } from '../src/clock.js';
import { loadConfig } from '../src/config.js';
import { transaction } from '../src/db/transaction.js';
import { Engine } from '../src/engine.js';
import { EngineEvents } from '../src/events.js';
import { memoryKeychain } from '../src/secrets/keychain.js';
import { fakeEmbedder } from './fake-embedder.js';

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

describe('replyEndedBy', () => {
  it('closes a chat’s tabs when its reply ends, not when a task it delegated ends', () => {
    expect(replyEndedBy({ id: 'reply', sessionId: 'chat', parentId: null })).toBe('chat');
    expect(replyEndedBy({ id: 'child', sessionId: 'chat', parentId: 'reply' })).toBeUndefined();
    expect(replyEndedBy({ id: 'job', sessionId: null, parentId: 'reply' })).toBe('job');
  });
});
