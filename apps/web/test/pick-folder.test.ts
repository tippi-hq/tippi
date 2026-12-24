import { describe, expect, it } from 'vitest';
import { pickFolderWith } from '../app/composables/usePickFolder.js';

const shell = (reply: unknown) => ({ postMessage: async () => reply });

describe('picking a folder in the app', () => {
  it('gives the chosen folder’s path, or nothing when the user cancels', async () => {
    expect(await pickFolderWith(shell('/Users/me/code/site'))).toBe('/Users/me/code/site');
    expect(await pickFolderWith(shell('C:\\Users\\me\\site'))).toBe('C:\\Users\\me\\site');
    expect(await pickFolderWith(shell(null))).toBeUndefined();
  });

  it('refuses an answer that is not a full path', async () => {
    await expect(pickFolderWith(shell('code/site'))).rejects.toThrow('unexpected answer');
    await expect(pickFolderWith(shell(42))).rejects.toThrow('unexpected answer');
  });
});
