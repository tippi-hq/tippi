import { beforeEach, describe, expect, it, vi } from 'vitest';
import { onScopeDispose, readonly, ref, shallowReadonly, shallowRef } from 'vue';

const asked: { type: string; id: string }[] = [];
const link = {
  postMessage: (text: string) => void asked.push(JSON.parse(text)),
  onmessage: null as ((event: { data: unknown }) => void) | null,
};
vi.stubGlobal('tippiPhone', link);
const toasts: { title: string }[] = [];
const navigateTo = vi.fn();
const reads = vi.fn(async (path: string) => new Response(`content of ${path}`));
for (const [name, value] of Object.entries({
  onScopeDispose,
  readonly,
  ref,
  shallowReadonly,
  shallowRef,
})) {
  vi.stubGlobal(name, value);
}
vi.stubGlobal('useToast', () => ({
  add: (toast: { title: string }) => ({ ...toast, id: toasts.push(toast) }),
  remove: (id: number) => toasts.splice(id - 1, 1),
}));
vi.stubGlobal('errorMessage', String);
vi.stubGlobal('navigateTo', navigateTo);
vi.stubGlobal('fetch', reads);

const { fetchThrough } = await import('@tippi/sdk');
fetchThrough(link);
const { usePhoneFiles } = await import('../app/composables/usePhoneFiles.js');

const settle = () => new Promise((resolve) => setImmediate(resolve));
const answer = async (message: object) => {
  link.onmessage?.({ data: JSON.stringify({ id: asked.at(-1)?.id, ...message }) });
  await settle();
};
const photo = { name: 'a.jpg', type: 'image/jpeg', size: 3, path: '/picked/a' };
const film = { name: 'b.mov', type: 'video/quicktime', size: 60_000_000 };

describe('files on a phone', () => {
  const files = usePhoneFiles();
  beforeEach(() => {
    asked.length = 0;
    toasts.length = 0;
    navigateTo.mockClear();
  });

  it('attaches what the user picked, and says what is too large', async () => {
    const picking = files.pick('photos', false);
    await answer({ type: 'picked', files: [photo, film] });
    const [picked, ...others] = await picking;
    expect(others).toEqual([]);
    expect([picked?.name, picked?.type]).toEqual(['a.jpg', 'image/jpeg']);
    expect(await picked?.text()).toBe('content of /picked/a');
    expect(toasts.map((toast) => toast.title)).toEqual(['b.mov can’t be sent']);
  });

  it('attaches the other files when one can’t be read', async () => {
    const picking = files.pick('photos', false);
    reads.mockImplementationOnce(async () => new Response(null, { status: 404 }));
    await answer({ type: 'picked', files: [{ ...photo, name: 'gone.jpg' }, photo] });
    expect((await picking).map((file) => file.name)).toEqual(['a.jpg']);
    expect(toasts.map((toast) => toast.title)).toEqual(['Couldn’t read gone.jpg']);
  });

  it('says that an app from before can’t open files, rather than wait for it', async () => {
    await files.bring('open', 'tippi-app://app/v1/projects/p/content?path=a', 'a');
    expect(asked).toEqual([]);
    expect(toasts).toHaveLength(1);
  });

  it('has the user pick a chat for what was shared, and then tells the app', async () => {
    const news = () => link.onmessage?.({ data: JSON.stringify({ type: 'shared' }) });
    files.start();
    await settle();
    await answer({ type: 'shared', shares: [], files: [], text: '' });
    expect(files.canPick.value).toBe(true);
    expect(navigateTo).not.toHaveBeenCalled();
    news();
    await settle();
    await answer({ type: 'shared', shares: [], files: [], text: '', waiting: true });
    expect(navigateTo).toHaveBeenCalledExactlyOnceWith('/share');
    expect(files.shared.value?.isPreparing).toBe(true);
    news();
    await settle();
    await answer({ type: 'shared', shares: ['1'], files: [photo], text: 'look' });
    const share = files.shared.value;
    expect(share).toMatchObject({ text: 'look', isPreparing: false });
    expect(share?.files.map((file) => file.name)).toEqual(['a.jpg']);
    // Nothing is taken yet, so a page that is reloaded gets it again.
    expect(asked.every((message) => message.type === 'shared')).toBe(true);
    if (share) files.dropShared(share);
    expect(asked.at(-1)).toEqual({ type: 'taken', shares: ['1'] });
    expect(files.shared.value).toBeUndefined();
  });

  it('keeps what is shared while the last share goes to its chat', async () => {
    const news = () => link.onmessage?.({ data: JSON.stringify({ type: 'shared' }) });
    news();
    await settle();
    await answer({ type: 'shared', shares: ['1'], files: [], text: 'one' });
    const first = files.shared.value;
    news();
    await settle();
    await answer({ type: 'shared', shares: ['1', '2'], files: [], text: 'one two' });
    if (first) files.dropShared(first);
    expect(asked.at(-1)).toEqual({ type: 'taken', shares: ['1'] });
    expect(files.shared.value?.shares).toEqual(['1', '2']);
  });

  it('has the app fetch a file, and says when that failed', async () => {
    const url = 'tippi-app://app/v1/projects/p/content?path=a%20b.pdf';
    const opening = files.bring('save', url, 'a b.pdf');
    expect(asked[0]).toMatchObject({
      type: 'file',
      ask: 'save',
      path: '/v1/projects/p/content?path=a%20b.pdf',
      name: 'a b.pdf',
    });
    expect(toasts.map((toast) => toast.title)).toEqual(['Getting a b.pdf…']);
    await answer({ type: 'file', status: 'failed' });
    await opening;
    expect(toasts.map((toast) => toast.title)).toEqual(['Could not save the file']);
    const cancelled = files.bring('open', url, 'a b.pdf');
    await answer({ type: 'file', status: 'cancelled' });
    await cancelled;
    expect(toasts).toHaveLength(1);
  });
});
