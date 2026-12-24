import type { Message } from '@tippi/protocol';
import { TippiApiError } from '@tippi/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, onScopeDispose, ref, shallowReadonly, shallowRef, watch } from 'vue';

const kept = new Map<string, unknown>();
/** The few calls of IndexedDB that the outbox makes. */
let isFull = false;
const store = {
  put: (value: unknown, key: string) => {
    if (isFull) throw new DOMException('No room', 'QuotaExceededError');
    kept.set(key, structuredClone(value));
  },
  delete: (key: string) => void kept.delete(key),
  getAll: () => [...kept.values()],
};
/** What the app that is open knows of the connection. */
const open = { connected: ref(false) };
const send = vi.fn();
const toasts: { title: string }[] = [];
const drafted: unknown[][] = [];
const upload = vi.fn();
for (const [name, value] of Object.entries({
  onScopeDispose,
  shallowReadonly,
  shallowRef,
  watch,
})) {
  vi.stubGlobal(name, value);
}
vi.stubGlobal(
  'pageStore',
  () => async (_: string, run: (on: typeof store) => unknown) => run(store),
);
vi.stubGlobal('useEngineConnected', () => open.connected);
vi.stubGlobal('useTippi', () => ({ sessions: { send, uploadInPieces: upload } }));
vi.stubGlobal('errorMessage', (error: unknown) => (error instanceof Error ? error.message : ''));
vi.stubGlobal(
  'wasLost',
  (error: unknown) => !(error instanceof TippiApiError) || error.status >= 500,
);
vi.stubGlobal('useToast', () => ({ add: (toast: { title: string }) => toasts.push(toast) }));
vi.stubGlobal('NEW_CHAT_DRAFT', 'new');
vi.stubGlobal('addToDraft', async (...draft: unknown[]) => void drafted.push(draft));

const settle = () => new Promise((resolve) => setImmediate(resolve));
const lost = new TypeError('The connection was lost');
const arrived = (id: string) => ({ message: { id } as Message, reply: { id: `${id}-reply` } });

describe('outbox', () => {
  let outbox: ReturnType<typeof import('../app/composables/useOutbox.js').useOutbox>;
  const states = () => outbox.waiting.value.map((message) => [message.content, message.state]);
  const add = (content: string, files: File[] = []) =>
    outbox.add({ sessionId: 'chat', content, files });

  /** The app opens again: nothing in memory, only what was kept. */
  async function reopen() {
    vi.resetModules();
    // The closed app no longer hears of it.
    open.connected = ref(false);
    outbox = (await import('../app/composables/useOutbox.js')).useOutbox();
    await outbox.start();
    await settle();
  }

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    kept.clear();
    isFull = false;
    toasts.length = 0;
    drafted.length = 0;
    open.connected.value = false;
    send.mockReset().mockImplementation(async (_, { content }) => arrived(content));
    upload.mockReset().mockImplementation(async (_, __, name) => ({ path: name }));
    await reopen();
  });
  afterEach(() => vi.useRealTimers());

  it('holds messages until the computer is back, then sends them in order', async () => {
    await add('one');
    await add('two');
    await settle();
    expect(send).not.toHaveBeenCalled();
    await reopen();
    expect(states()).toEqual([
      ['one', 'waiting'],
      ['two', 'waiting'],
    ]);
    open.connected.value = true;
    await settle();
    expect(send.mock.calls.map(([, message]) => message.content)).toEqual(['one', 'two']);
    expect(states()).toEqual([]);
    expect(kept.size).toBe(0);
  });

  it('sends one again with the same ID when nobody knows whether it arrived', async () => {
    open.connected.value = true;
    send.mockRejectedValueOnce(lost);
    await add('hi');
    await settle();
    expect(states()).toEqual([['hi', 'unsure']]);
    open.connected.value = false;
    await nextTick();
    await reopen();
    open.connected.value = true;
    await settle();
    const [first, second] = send.mock.calls.map(([, message]) => message.sendId);
    expect(second).toBe(first);
    expect(states()).toEqual([]);
  });

  it('doesn’t call one waiting that was on its way when the app was closed', async () => {
    open.connected.value = true;
    send.mockReturnValueOnce(new Promise(() => undefined));
    await add('hi');
    await settle();
    expect(states()).toEqual([['hi', 'sending']]);
    open.connected.value = false;
    await reopen();
    expect(states()).toEqual([['hi', 'unsure']]);
  });

  it('keeps one for a chat that is changing hands until the new agent has it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    open.connected.value = true;
    // The outbox that opened again has its own copy of the SDK.
    const sdk = await import('@tippi/sdk');
    send.mockRejectedValueOnce(new sdk.TippiApiError(423, 'Another agent takes over'));
    await add('one');
    await add('two');
    await settle();
    expect(states()).toEqual([
      ['one', 'waiting'],
      ['two', 'waiting'],
    ]);
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(send.mock.calls.map(([, message]) => message.content)).toEqual(['one', 'one', 'two']);
    expect(states()).toEqual([]);
  });

  it('says why the engine refused one, and goes on with the next', async () => {
    open.connected.value = true;
    send.mockRejectedValueOnce(new TippiApiError(409, 'This chat is archived'));
    await add('one');
    await add('two');
    await settle();
    expect(states()).toEqual([['one', 'refused']]);
    expect(outbox.waiting.value[0]?.problem).toBe('This chat is archived');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('uploads each file once', async () => {
    open.connected.value = true;
    upload
      .mockImplementationOnce(async () => ({ path: 'a' }))
      .mockImplementationOnce(async () => {
        throw lost;
      });
    await add('files', [new File(['a'], 'a'), new File(['b'], 'b')]);
    await settle();
    expect(states()).toEqual([['files', 'waiting']]);
    open.connected.value = false;
    await nextTick();
    open.connected.value = true;
    await settle();
    expect(upload.mock.calls.map(([, , name]) => name)).toEqual(['a', 'b', 'b']);
    expect(send.mock.calls[0]?.[1].attachments).toEqual([{ path: 'a' }, { path: 'b' }]);
  });

  it('never sends one that was taken back, even while its files go', async () => {
    open.connected.value = true;
    let uploaded = (_: unknown) => {};
    upload.mockReturnValueOnce(new Promise((resolve) => (uploaded = resolve)));
    await add('hi', [new File(['a'], 'a')]);
    const signal: AbortSignal = upload.mock.calls[0]?.at(-1);
    expect(signal.aborted).toBe(false);
    await outbox.drop(outbox.waiting.value[0]?.id ?? '');
    expect(signal.aborted).toBe(true);
    uploaded({ path: 'a' });
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(kept.size).toBe(0);
  });

  it('goes on with other chats when one keeps failing, and lets the user take that one back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    open.connected.value = true;
    send.mockImplementation(async (chat, { content }) => {
      if (chat === 'chat') throw new TippiApiError(500, 'Broken');
      return arrived(content);
    });
    await add('one');
    await add('two');
    await outbox.add({ sessionId: 'other', content: 'three', files: [] });
    await settle();
    // Never the second before the first.
    expect(states()).toEqual([
      ['one', 'unsure'],
      ['two', 'waiting'],
    ]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(outbox.waiting.value[0]?.problem).toBeUndefined();
    for (let times = 0; times < 2; times++) {
      await vi.advanceTimersByTimeAsync(10_000);
      await settle();
    }
    expect(outbox.waiting.value[0]?.problem).toBe('Broken');
    await outbox.drop(outbox.waiting.value[0]?.id ?? '');
    send.mockImplementation(async (_, { content }) => arrived(content));
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(states()).toEqual([]);
  });

  it('moves a message to a new chat when its own was deleted meanwhile', async () => {
    const file = new File(['a'], 'a');
    await add('one', [file]);
    // The outbox that opened again has its own copy of the SDK.
    const sdk = await import('@tippi/sdk');
    send.mockRejectedValueOnce(new sdk.TippiApiError(404, 'No such chat'));
    open.connected.value = true;
    await settle();
    expect(drafted).toEqual([['new', 'one', [file]]]);
    expect(toasts.map((toast) => toast.title)).toEqual(['That chat was deleted']);
    expect(states()).toEqual([]);
    expect(kept.size).toBe(0);
  });

  it('sends what is stored although the phone has no room left', async () => {
    await add('one');
    isFull = true;
    await expect(add('two')).rejects.toThrow('No room');
    open.connected.value = true;
    await settle();
    expect(send.mock.calls.map(([, message]) => message.content)).toEqual(['one']);
    expect(states()).toEqual([]);
  });

  it('forgets what waits for a deleted chat', async () => {
    await add('one');
    await outbox.add({ sessionId: 'other', content: 'two', files: [] });
    const { dropWaiting } = await import('../app/composables/useOutbox.js');
    await dropWaiting('chat');
    expect(states()).toEqual([['two', 'waiting']]);
    expect(kept.size).toBe(1);
  });
});
