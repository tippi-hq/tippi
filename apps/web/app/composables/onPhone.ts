import { phoneLink } from '@tippi/sdk';

const app = phoneLink();

/** Whether this page runs in a phone app. It then shows one screen at a time, each with a way back. */
export const onPhone = app !== undefined;

/** What a page calls the computer it runs on: a phone shows the same page from elsewhere. */
export const thisMac = onPhone ? 'your Mac' : 'this Mac';

/** Opens the phone app's own list of paired computers and servers, to switch, pair and unpair. */
export const openMachines = () => app?.postMessage(JSON.stringify({ type: 'machines' }));
