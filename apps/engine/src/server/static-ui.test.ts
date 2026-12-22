import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { staticUi } from './static-ui.js';

describe('static UI', () => {
  const root = mkdtempSync(join(tmpdir(), 'tippi-ui-'));
  mkdirSync(join(root, '_nuxt'));
  writeFileSync(join(root, 'index.html'), '<html>app</html>');
  writeFileSync(join(root, '_nuxt', 'app.abc.js'), 'js');
  writeFileSync(join(tmpdir(), 'tippi-outside.txt'), 'secret');
  writeFileSync(join(root, '_nuxt', 'pdf.worker.mjs'), 'js');
  const serve = staticUi(root);

  it('serves files, and index.html for client routes', async () => {
    expect((await serve('/_nuxt/app.abc.js'))?.immutable).toBe(true);
    expect(String((await serve('/chat/123'))?.body)).toBe('<html>app</html>');
    expect(await serve('/missing.js')).toBeUndefined();
  });

  it('serves module workers as scripts, or browsers refuse to run them', async () => {
    expect((await serve('/_nuxt/pdf.worker.mjs'))?.type).toMatch(/^text\/javascript/);
  });

  it('never reads outside its folder', async () => {
    expect(await serve('/../tippi-outside.txt')).toBeUndefined();
    expect(await serve('/%2e%2e/tippi-outside.txt')).toBeUndefined();
    expect(await serve('/%E0%A4%A')).toBeUndefined();
  });
});
