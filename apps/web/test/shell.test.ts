import { afterEach, describe, expect, it, vi } from 'vitest';
import { platformWords, shellHandler } from '../app/composables/shell.js';

afterEach(() => vi.unstubAllGlobals());

const handlers = (reply: string) => ({ openFile: { postMessage: async () => reply } });

describe('the bridge to the app window', () => {
  it('is WebKit’s in the Mac app, and tippi’s own on Windows and Linux', async () => {
    vi.stubGlobal('window', { webkit: { messageHandlers: handlers('webkit') } });
    expect(await shellHandler<string>('openFile')?.postMessage('/a')).toBe('webkit');
    vi.stubGlobal('window', { tippiShell: handlers('windows') });
    expect(await shellHandler<string>('openFile')?.postMessage('C:\\a')).toBe('windows');
  });

  it('is missing in a browser, and for what an older app can’t do', () => {
    vi.stubGlobal('window', {});
    expect(shellHandler('openFile')).toBeUndefined();
    vi.stubGlobal('window', { webkit: { messageHandlers: handlers('') } });
    expect(shellHandler('newerThing')).toBeUndefined();
  });
});

describe('the words for each system', () => {
  it('fit the app’s system, and are the Mac’s in a browser', () => {
    expect(platformWords('windows').computer).toBe('PC');
    expect(platformWords('linux').shortcut('N')).toBe('Ctrl+N');
    expect(platformWords('mac').fileManager).toBe('Finder');
    expect(platformWords('').computer).toBe('Mac');
    // Paired with any of them.
    expect(platformWords('phone').computer).toBe('computer');
  });
});
