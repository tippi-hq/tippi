import {
  onPhoneShare,
  openOnPhone,
  type PhoneFile,
  type PhoneShare,
  type PickFrom,
  phoneLink,
  pickOnPhone,
  sharedOnPhone,
  takenOnPhone,
} from '@tippi/sdk';

const app = phoneLink();
/** Whether the app can pick files. One from before that leaves it to the web view. */
const canPick = ref(false);
interface Shared extends Pick<PhoneShare, 'shares' | 'text'> {
  files: File[];
  /** The app is still making something smaller. */
  isPreparing: boolean;
}
/**
 * What other apps shared, until the user picks a chat for it. The app keeps it until then, so a page
 * that is reloaded gets it again.
 */
const shared = shallowRef<Shared>();
/** One question at a time: the answer to the last one counts. */
let turn: Promise<unknown> = Promise.resolve();

const NOT_OPENED = {
  'too-large': 'It is too large to get to your phone.',
  failed: 'It didn’t arrive, or no app here can open it.',
};

/** The app keeps a file only until it is read, so this works once for each. */
async function read(path: string, { name, type }: PhoneFile): Promise<File | undefined> {
  try {
    const response = await fetch(path);
    return response.ok ? new File([await response.blob()], name, { type }) : undefined;
  } catch {
    return undefined;
  }
}

/** Files between the page and the phone it runs on (CHAT-3). */
export function usePhoneFiles() {
  const toast = useToast();

  /** All that can be read. The user hears of the others. */
  async function readAll(found: PhoneFile[]): Promise<File[]> {
    const files: File[] = [];
    const tooLarge: string[] = [];
    const unreadable: string[] = [];
    for (const each of found) {
      const file = each.path === undefined ? undefined : await read(each.path, each);
      if (file) files.push(file);
      else (each.path === undefined ? tooLarge : unreadable).push(each.name);
    }
    if (tooLarge.length) {
      toast.add({
        title: `${tooLarge.join(', ')} can’t be sent`,
        description: 'Files from a phone can be at most 50 MB.',
        color: 'warning',
      });
    }
    if (unreadable.length) {
      toast.add({ title: `Couldn’t read ${unreadable.join(', ')}`, color: 'error' });
    }
    return files;
  }

  /** The files the user picked, none if they changed their mind. */
  async function pick(from: PickFrom, original: boolean): Promise<File[]> {
    if (!app) return [];
    return readAll(await pickOnPhone(app, from, original));
  }

  async function takeShared() {
    if (!app) return;
    const share = await sharedOnPhone(app);
    if (!share) return;
    canPick.value = true;
    const { shares, text, waiting: isPreparing = false } = share;
    const files = await readAll(share.files);
    if (!files.length && !text && !isPreparing) {
      // None of it can be sent, and the user knows why.
      if (shares.length) takenOnPhone(app, shares);
      shared.value = undefined;
      return;
    }
    shared.value = { shares, files, text, isPreparing };
    await navigateTo('/share');
  }

  const askForShared = () => {
    turn = turn.then(takeShared).catch((error: unknown) => {
      console.warn('phone.share_failed', errorMessage(error));
    });
  };

  /** `share` is in a chat, or the user doesn't want it. More may have come since. */
  function dropShared(share: Shared) {
    if (shared.value === share) shared.value = undefined;
    if (app && share.shares.length) takenOnPhone(app, share.shares);
  }

  /** Listens to other apps for as long as this scope lives, and takes what they shared before. */
  function start() {
    onScopeDispose(onPhoneShare(askForShared));
    askForShared();
  }

  /** Opens a file of the engine's with an app on this phone, or saves it here. */
  async function bring(how: 'open' | 'save', url: string, name: string) {
    if (!app) return;
    if (!canPick.value) {
      toast.add({ title: 'Update the tippi app to open files here', color: 'warning' });
      return;
    }
    const { pathname, search } = new URL(url);
    // A large one takes a while, and the app shows nothing until it is there.
    const waiting = toast.add({
      title: `Getting ${name}…`,
      icon: 'i-tabler-download',
      duration: 0,
    });
    const status = await openOnPhone(app, how, { path: pathname + search, name });
    toast.remove(waiting.id);
    if (status !== 'too-large' && status !== 'failed') return;
    const title = how === 'open' ? 'Could not open the file' : 'Could not save the file';
    toast.add({ title, description: NOT_OPENED[status], color: 'error' });
  }

  return {
    canPick: readonly(canPick),
    shared: shallowReadonly(shared),
    pick,
    start,
    dropShared,
    bring,
  };
}
