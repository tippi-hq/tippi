import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type EffectScope, effectScope, onScopeDispose, ref, watch } from 'vue';
import { useSavedChats } from '../app/composables/useSavedChats.js';

const saved = new Map<string, string>();
const connected = ref(false);
const sessions = ref<{ id: string; agentId: string; updatedAt: number }[]>([]);
/** What the engine was asked for, in order. */
const asked: string[] = [];
const fails = new Set<string>();
const broken = new Set<string>();
async function ask(what: string) {
  asked.push(what);
  if (broken.has(what) || fails.delete(what)) throw new TypeError('The connection was lost');
  return [];
}

vi.stubGlobal('watch', watch);
vi.stubGlobal('onScopeDispose', onScopeDispose);
vi.stubGlobal('errorMessage', String);
vi.stubGlobal('useEngineConnected', () => connected);
vi.stubGlobal('useSessions', () => ({ sessions, listed: sessions }));
vi.stubGlobal('useProjects', () => ({ projects: ref([]), loaded: ref(true) }));
vi.stubGlobal('usePermissionMode', () => ({ load: () => ask('mode') }));
vi.stubGlobal('useScheduledJobs', () => ({ loadFor: async () => undefined }));
vi.stubGlobal('useTippi', () => ({
  sessions: {
    messages: (id: string) => ask(`messages ${id}`),
    artifacts: (id: string) => ask(`artifacts ${id}`),
  },
  approvals: { list: (id: string) => ask(`approvals ${id}`) },
  agents: { get: (id: string) => ask(`agent ${id}`) },
}));
vi.stubGlobal('savedAnswers', {
  get: async (path: string) => saved.get(path),
  put: async (path: string, text: string) => void saved.set(path, text),
  keepOnly: async () => undefined,
});

const chat = (id: string, updatedAt = 1) => ({ id, agentId: 'ada', updatedAt });
const whole = (id: string) => [`messages ${id}`, `approvals ${id}`, `artifacts ${id}`, 'agent ada'];
let scope: EffectScope;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  saved.clear();
  fails.clear();
  broken.clear();
  asked.length = 0;
  connected.value = false;
  sessions.value = [chat('a'), chat('b')];
  scope = effectScope();
  scope.run(useSavedChats);
});
afterEach(() => {
  scope.stop();
  vi.useRealTimers();
});

it('reads all that a chat needs to open, once the phone is connected', async () => {
  await vi.advanceTimersByTimeAsync(60_000);
  expect(asked).toEqual([]);
  connected.value = true;
  await vi.advanceTimersByTimeAsync(3_000);
  expect(asked).toEqual(['mode', ...whole('a'), ...whole('b')]);
});

it('reads only what is new after that', async () => {
  connected.value = true;
  await vi.advanceTimersByTimeAsync(3_000);
  asked.length = 0;
  sessions.value = [chat('b', 2), chat('a')];
  await vi.advanceTimersByTimeAsync(3_000);
  expect(asked).toEqual(['mode', ...whole('b')]);
});

it('goes on by itself when an answer was lost', async () => {
  fails.add('approvals b');
  connected.value = true;
  await vi.advanceTimersByTimeAsync(3_000);
  asked.length = 0;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(asked).toEqual(['mode', ...whole('b')]);
});

it('reads the others when one can’t be read, which it tries ever less often', async () => {
  broken.add('messages a');
  connected.value = true;
  await vi.advanceTimersByTimeAsync(3_000);
  expect(asked).toEqual(['mode', ...whole('a'), ...whole('b')]);
  asked.length = 0;
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(asked.filter((what) => what === 'messages a').length).toBe(6);
  expect(asked).not.toContain('messages b');
});
