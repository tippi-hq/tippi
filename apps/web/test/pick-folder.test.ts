import { describe, expect, it } from 'vitest';
import { pickFolderWith } from '../app/composables/usePickFolder.js';

const mac = (reply: unknown) => ({ postMessage: async () => reply });

describe('picking a folder in the Mac app', () => {
  it('gives the chosen folder’s path, or nothing when the user cancels', async () => {
    expect(await pickFolderWith(mac('/Users/me/code/site'))).toBe('/Users/me/code/site');
    expect(await pickFolderWith(mac(null))).toBeUndefined();
  });

  it('refuses an answer that is not a full path', async () => {
    await expect(pickFolderWith(mac('code/site'))).rejects.toThrow('unexpected answer');
    await expect(pickFolderWith(mac(42))).rejects.toThrow('unexpected answer');
  });
});
