import { phoneLink } from '@tippi/sdk';
import { platformWords } from './shell.js';

const app = phoneLink();

/** Whether this page runs in a phone app. It then shows one screen at a time, each with a way back. */
export const onPhone = app !== undefined;

/** What a page calls the computer it runs on: a phone shows the same page from elsewhere. */
export const thisComputer = `${onPhone ? 'your' : 'this'} ${platformWords(onPhone ? 'phone' : undefined).computer}`;

/** Whether a path is one of the chat screens. They read themselves again, and say when they can't. */
export const isChatScreen = (path: string) => /^\/($|chats?($|\/))/.test(path);

/** Whether a screen stays open when a phone reconnects. Starting onboarding over would end its sign-in. */
export const staysOpen = (path: string) => path === '/welcome' || isChatScreen(path);

/** Opens the phone app's own list of paired computers and servers, to switch, pair and unpair. */
export const openMachines = () => app?.postMessage(JSON.stringify({ type: 'machines' }));
