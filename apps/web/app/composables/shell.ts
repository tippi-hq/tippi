/** Something the app window does for the page, such as opening a file. */
export interface ShellHandler<Request> {
  postMessage(body: Request): Promise<unknown>;
}

type Handlers = Record<string, ShellHandler<never> | undefined>;

/**
 * The app window's handler called `name`, or undefined in a browser, and in an app older than the
 * handler: the engine and its pages update on their own. WebKit provides the handlers in the
 * Mac app. The Windows and Linux apps add the same ones as `tippiShell`.
 */
export function shellHandler<Request>(name: string): ShellHandler<Request> | undefined {
  const page = window as { tippiShell?: Handlers; webkit?: { messageHandlers?: Handlers } };
  return (page.tippiShell ?? page.webkit?.messageHandlers)?.[name];
}

export type ShellKind = 'mac' | 'windows' | 'linux' | 'phone';

/** What each system calls the things the page talks about. */
const WORDS = {
  mac: {
    computer: 'Mac',
    system: 'macOS',
    systemSettings: 'System Settings',
    fileManager: 'Finder',
    secrets: 'your macOS Keychain',
    tray: 'menu bar',
    startupApps: 'Login Items',
    shortcut: (key: string) => `⌘${key}`,
    enter: '⌘ Enter',
    quickLook: true,
  },
  windows: {
    computer: 'PC',
    system: 'Windows',
    systemSettings: 'Windows Settings',
    fileManager: 'File Explorer',
    secrets: 'your Windows account',
    tray: 'system tray',
    startupApps: 'Startup Apps',
    shortcut: (key: string) => `Ctrl+${key}`,
    enter: 'Ctrl+Enter',
    quickLook: false,
  },
  linux: {
    computer: 'computer',
    system: 'Your system',
    systemSettings: 'system settings',
    fileManager: 'the file manager',
    secrets: 'your keyring',
    tray: 'system tray',
    startupApps: 'startup apps',
    shortcut: (key: string) => `Ctrl+${key}`,
    enter: 'Ctrl+Enter',
    quickLook: false,
  },
} as const;

/**
 * The words for the system tippi's app runs on. A browser gets the Mac's, where tippi began. A phone
 * may be paired with any computer, so it gets the words that name none, which are Linux's.
 */
export function platformWords(shell = globalThis.document?.documentElement.dataset.shell) {
  if (shell === 'phone') return WORDS.linux;
  return WORDS[shell === 'windows' || shell === 'linux' ? shell : 'mac'];
}
