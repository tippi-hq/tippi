import { describe, expect, it } from 'vitest';
import { type OpenFileHandler, openWorkspaceFile } from '../app/composables/useOpenFile.js';

const CONTENT_URL = 'http://127.0.0.1:4100/v1/workspaces/W1/content?path=artifacts%2Fafter.mp4';
const ON_DISK = '/Users/me/tippi/W1/artifacts/after.mp4';

function engine() {
  const located: string[] = [];
  return {
    located,
    workspaces: {
      contentUrl: () => CONTENT_URL,
      location: async (_id: string, path: string) => {
        located.push(path);
        return { path: ON_DISK };
      },
    },
  };
}

function mac(reply: unknown) {
  const posted: string[] = [];
  const handler: OpenFileHandler = {
    postMessage: async (path) => {
      posted.push(path);
      return reply;
    },
  };
  return { posted, handler };
}

describe('openWorkspaceFile', () => {
  it('in the Mac app, hands the file on disk to the app and opens no engine URL', async () => {
    const { located, workspaces } = engine();
    const app = mac('opened');
    const tabs: string[] = [];
    await openWorkspaceFile(app.handler, workspaces, 'W1', 'artifacts/after.mp4', (url) =>
      tabs.push(url),
    );
    expect(located).toEqual(['artifacts/after.mp4']);
    expect(app.posted).toEqual([ON_DISK]);
    expect(tabs).toEqual([]);
  });

  it('accepts a file the Mac app showed in Finder instead', async () => {
    const app = mac('revealed');
    await expect(
      openWorkspaceFile(app.handler, engine().workspaces, 'W1', 'run.command', () => {}),
    ).resolves.toBeUndefined();
  });

  it('fails on an answer the Mac app never sends', async () => {
    await expect(
      openWorkspaceFile(mac(true).handler, engine().workspaces, 'W1', 'a.png', () => {}),
    ).rejects.toThrow('unexpected answer');
  });

  it('in a browser, opens the file in a new tab without asking where it is', async () => {
    const { located, workspaces } = engine();
    const tabs: string[] = [];
    await openWorkspaceFile(undefined, workspaces, 'W1', 'artifacts/after.mp4', (url) =>
      tabs.push(url),
    );
    expect(tabs).toEqual([CONTENT_URL]);
    expect(located).toEqual([]);
  });
});
