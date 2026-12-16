import type { Session } from '@tippi/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, type Ref, ref } from 'vue';

// The composables use Nuxt auto-imports; stand in the few they need.
const states = new Map<string, Ref<unknown>>();
const navigateTo = vi.fn();
const storage = new Map<string, string>();
vi.stubGlobal('computed', computed);
vi.stubGlobal('navigateTo', navigateTo);
vi.stubGlobal('useState', (key: string, init: () => unknown) => {
  if (!states.has(key)) states.set(key, ref(init()));
  return states.get(key);
});
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
});

const { useChatStatus } = await import('../app/composables/useChatStatus.js');
const { useChatTabs } = await import('../app/composables/useChatTabs.js');

const session = (id: string, updatedAt: number): Session => ({
  id,
  workspaceId: 'w',
  agentId: 'a',
  title: id,
  createdAt: 0,
  updatedAt,
});

beforeEach(() => {
  states.clear();
  navigateTo.mockClear();
});

describe('chat status', () => {
  it('shows a chat as working, then waiting for the user, then idle', () => {
    const { activity, track } = useChatStatus();
    track({ id: 't1', sessionId: 's1', state: 'running', waitingFor: null });
    expect(activity.value.s1).toBe('running');

    track({
      id: 't1',
      sessionId: 's1',
      state: 'waiting',
      waitingFor: { kind: 'approval', approvalId: 'p' },
    });
    expect(activity.value.s1).toBe('waiting');

    track({ id: 't1', sessionId: 's1', state: 'done', waitingFor: null });
    expect(activity.value.s1).toBeUndefined();
  });

  it('counts a task waiting on another agent as working, and waiting for the user wins', () => {
    const { activity, track } = useChatStatus();
    track({
      id: 't1',
      sessionId: 's1',
      state: 'waiting',
      waitingFor: { kind: 'child', taskId: 't2' },
    });
    expect(activity.value.s1).toBe('running');

    track({
      id: 't3',
      sessionId: 's1',
      state: 'waiting',
      waitingFor: { kind: 'user', question: 'Which?' },
    });
    track({ id: 't4', sessionId: 's1', state: 'running', waitingFor: null });
    expect(activity.value.s1).toBe('waiting');
  });

  it('marks a chat unread when it changes after the user saw it', () => {
    const { unread, remember, markSeen } = useChatStatus();
    expect(unread(session('s1', 5))).toBe(false);

    remember([session('s1', 5)]);
    expect(unread(session('s1', 9))).toBe(true);

    markSeen([session('s1', 9)]);
    expect(unread(session('s1', 9))).toBe(false);
  });
});

describe('chat tabs', () => {
  it('opens each chat once and keeps tabs across reloads', () => {
    const tabs = useChatTabs();
    tabs.open('s1');
    tabs.open('s2');
    tabs.open('s1');
    expect(tabs.tabs.value).toEqual(['s1', 's2']);

    states.clear();
    expect(useChatTabs().tabs.value).toEqual(['s1', 's2']);
  });

  it('moves to a neighbour when the chat in view closes, and to a new chat after the last', async () => {
    const tabs = useChatTabs();
    for (const id of ['s1', 's2', 's3']) tabs.open(id);

    await tabs.close('s1', 's3');
    expect(navigateTo).not.toHaveBeenCalled();

    await tabs.close('s3', 's3');
    expect(navigateTo).toHaveBeenLastCalledWith('/chat/s2');

    await tabs.close('s2', 's2');
    expect(navigateTo).toHaveBeenLastCalledWith('/');
    expect(tabs.tabs.value).toEqual([]);
  });
});
