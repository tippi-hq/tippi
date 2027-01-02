import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, type Ref, ref } from 'vue';
import { fakePreferences } from './fake-preferences.js';

// The composables use Nuxt auto-imports; stand in the few they need.
const states = new Map<string, Ref<unknown>>();
const navigateTo = vi.fn();
let kept = fakePreferences();
vi.stubGlobal('computed', computed);
vi.stubGlobal('navigateTo', navigateTo);
vi.stubGlobal('useState', (key: string, init: () => unknown) => {
  if (!states.has(key)) states.set(key, ref(init()));
  return states.get(key);
});
vi.stubGlobal('usePreferences', () => kept);
vi.stubGlobal('onPhone', false);

const { useChatStatus } = await import('../app/composables/useChatStatus.js');
const { useChatTabs } = await import('../app/composables/useChatTabs.js');

beforeEach(() => {
  states.clear();
  kept = fakePreferences();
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

  it('shows a chat waiting while its CLI agent holds a call for approval', () => {
    const { activity, track } = useChatStatus();
    const held = { id: 't1', sessionId: 's1', state: 'running' as const };
    track({ ...held, waitingFor: { kind: 'approval', approvalId: 'p' } });
    expect(activity.value.s1).toBe('waiting');

    track({ ...held, waitingFor: null });
    expect(activity.value.s1).toBe('running');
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

  it('keeps a reply finished that ends while the tasks are read', async () => {
    const running = { id: 't1', sessionId: 's1', state: 'running' as const, waitingFor: null };
    let answer: (tasks: unknown[]) => void = () => undefined;
    const list = ({ state }: { state: string }) =>
      state === 'running' ? new Promise((resolve) => (answer = resolve)) : Promise.resolve([]);
    vi.stubGlobal('useTippi', () => ({ tasks: { list } }));
    const { activity, track, refresh } = useChatStatus();
    const read = refresh();
    track({ ...running, state: 'done' });
    answer([running, { ...running, id: 't2', sessionId: 's2' }]);
    await read;
    expect(activity.value).toEqual({ s2: 'running' });
  });

  it('keeps what the latest read found when an earlier one answers after it', async () => {
    const running = { id: 't1', sessionId: 's1', state: 'running' as const, waitingFor: null };
    const answers: ((tasks: unknown[]) => void)[] = [];
    const list = ({ state }: { state: string }) =>
      state === 'running' ? new Promise((resolve) => answers.push(resolve)) : Promise.resolve([]);
    vi.stubGlobal('useTippi', () => ({ tasks: { list } }));
    const { activity, refresh } = useChatStatus();
    const reads = [refresh(), refresh()];
    answers[1]?.([]);
    await reads[1];
    answers[0]?.([running]);
    await reads[0];
    expect(activity.value).toEqual({});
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
