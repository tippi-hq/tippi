import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { staticUi } from './static-ui.js';

describe('static UI', () => {
  const root = mkdtempSync(join(tmpdir(), 'dotkin-ui-'));
  mkdirSync(join(root, '_nuxt'));
  writeFileSync(join(root, 'index.html'), '<html>app</html>');
  writeFileSync(join(root, '_nuxt', 'app.abc.js'), 'js');
  writeFileSync(join(tmpdir(), 'dotkin-outside.txt'), 'secret');
  const serve = staticUi(root);

  it('serves files, and index.html for client routes', async () => {
    expect((await serve('/_nuxt/app.abc.js'))?.immutable).toBe(true);
    expect(String((await serve('/chat/123'))?.body)).toBe('<html>app</html>');
    expect(await serve('/missing.js')).toBeUndefined();
  });

  it('never reads outside its folder', async () => {
    expect(await serve('/../dotkin-outside.txt')).toBeUndefined();
    expect(await serve('/%2e%2e/dotkin-outside.txt')).toBeUndefined();
    expect(await serve('/%E0%A4%A')).toBeUndefined();
  });
});
