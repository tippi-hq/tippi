import { describe, expect, it } from 'vitest';
import type { ShellHandler } from '../app/composables/shell.js';
import { openProjectFile } from '../app/composables/useOpenFile.js';

const CONTENT_URL = 'http://127.0.0.1:4100/v1/projects/W1/content?path=artifacts%2Fafter.mp4';
const ON_DISK = '/Users/me/tippi/W1/artifacts/after.mp4';

function engine() {
  const located: string[] = [];
  return {
    located,
    projects: {
      contentUrl: () => CONTENT_URL,
      location: async (_id: string, path: string) => {
        located.push(path);
        return { path: ON_DISK };
      },
    },
  };
}

function shell(reply: unknown) {
  const posted: string[] = [];
  const handler: ShellHandler<string> = {
    postMessage: async (path) => {
      posted.push(path);
      return reply;
    },
  };
  return { posted, handler };
}

describe('openProjectFile', () => {
  it('in the app, hands the file on disk to the app and opens no engine URL', async () => {
    const { located, projects } = engine();
    const app = shell('opened');
    const tabs: string[] = [];
    await openProjectFile(app.handler, projects, 'W1', 'artifacts/after.mp4', (url) =>
      tabs.push(url),
    );
    expect(located).toEqual(['artifacts/after.mp4']);
    expect(app.posted).toEqual([ON_DISK]);
    expect(tabs).toEqual([]);
  });

  it('accepts a file the app showed in its folder instead', async () => {
    const app = shell('revealed');
    await expect(
      openProjectFile(app.handler, engine().projects, 'W1', 'run.command', () => {}),
    ).resolves.toBeUndefined();
  });

  it('fails on an answer the app never sends', async () => {
    await expect(
      openProjectFile(shell(true).handler, engine().projects, 'W1', 'a.png', () => {}),
    ).rejects.toThrow('unexpected answer');
  });

  it('in a browser, opens the file in a new tab without asking where it is', async () => {
    const { located, projects } = engine();
    const tabs: string[] = [];
    await openProjectFile(undefined, projects, 'W1', 'artifacts/after.mp4', (url) =>
      tabs.push(url),
    );
    expect(tabs).toEqual([CONTENT_URL]);
    expect(located).toEqual([]);
  });
});
