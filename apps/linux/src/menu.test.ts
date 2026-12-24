import { describe, expect, it } from 'vitest';
import { menuItems } from './menu.js';

const NOW = 1_800_000_000_000;
const labels = (state: Partial<Parameters<typeof menuItems>[0]>) =>
  menuItems({ chats: [], browsers: [], update: null, ...state }, NOW).flatMap((item) =>
    item.kind === 'item' ? [item.label] : [],
  );
const chat = {
  sessionId: 'S1',
  title: 'Plan the launch',
  agentName: 'Ada',
  status: 'idle',
  step: null,
  updatedAt: NOW - 5 * 60_000,
} as const;

describe('tippi’s menu', () => {
  it('has the app’s own items when nothing is going on', () => {
    expect(labels({})).toEqual(['New chat', 'Open tippi', 'Settings', 'Quit tippi']);
  });

  it('says what each chat is doing, and offers to stop only one at work', () => {
    expect(
      labels({
        chats: [
          chat,
          { ...chat, sessionId: 'S2', status: 'running', step: 'Searching the web' },
          { ...chat, sessionId: 'S3', status: 'unread', updatedAt: NOW - 26 * 3_600_000 },
        ],
      }).slice(1, 5),
    ).toEqual([
      'Plan the launch · Ada · 5 min ago',
      'Plan the launch · Ada · Working · Searching the web',
      'Plan the launch · Ada · Unread · yesterday',
      'Stop “Plan the launch”',
    ]);
  });

  it('shows running browsers and a waiting update', () => {
    const update = { build: 9, notesUrl: 'https://tippi.dev/9' };
    const all = labels({ browsers: [{ projectId: 'P1', name: 'Taxes' }], update });
    expect(all).toContain('Browser running · Taxes');
    expect(all).toContain('Update ready: install build 9');
  });
});
