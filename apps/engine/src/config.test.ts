import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dataFolder, loadConfig } from './config.js';

describe('loadConfig', () => {
  it('reports the release the app passes in (TP-259)', () => {
    const config = loadConfig({
      TIPPI_HOME: '/tmp/tippi',
      TIPPI_VERSION: '0.1.4',
      TIPPI_BUILD: '5',
    });
    expect(config.release).toMatchObject({ version: '0.1.4', build: 5 });
  });

  it('calls an engine started outside the app a dev build, not a release', () => {
    expect(loadConfig({ TIPPI_HOME: '/tmp/tippi' }).release).toMatchObject({
      version: 'dev',
      build: 0,
    });
  });

  it('keeps its data where each system keeps apps’ data', () => {
    const home = join('/', 'home', 'me');
    expect(dataFolder(home, {}, 'darwin')).toBe(join(home, 'Library', 'Application Support'));
    expect(dataFolder(home, {}, 'linux')).toBe(join(home, '.local', 'share'));
    expect(dataFolder(home, { XDG_DATA_HOME: '/data' }, 'linux')).toBe('/data');
    expect(dataFolder(home, { LOCALAPPDATA: 'D:\\Local' }, 'win32')).toBe('D:\\Local');
  });
});
