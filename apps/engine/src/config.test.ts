import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

describe('loadConfig', () => {
  it('reports the release the Mac app passes in (TP-259)', () => {
    const config = loadConfig({
      TIPPI_HOME: '/tmp/tippi',
      TIPPI_VERSION: '0.1.4',
      TIPPI_BUILD: '5',
    });
    expect(config.release).toMatchObject({ version: '0.1.4', build: 5 });
  });

  it('calls an engine started outside the Mac app a dev build, not a release', () => {
    expect(loadConfig({ TIPPI_HOME: '/tmp/tippi' }).release).toMatchObject({
      version: 'dev',
      build: 0,
    });
  });
});
