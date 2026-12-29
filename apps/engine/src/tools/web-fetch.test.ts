import { describe, expect, it } from 'vitest';
import { assertPublicHost, pageText } from './web-fetch.js';

describe('web_fetch guards', () => {
  it('refuses loopback, private and link-local addresses', async () => {
    for (const host of [
      '127.0.0.1',
      'localhost',
      '10.1.2.3',
      '192.168.1.1',
      '169.254.169.254',
      '[::1]',
      // As `URL` writes ::ffff:127.0.0.1 and ::ffff:169.254.169.254.
      '[::ffff:7f00:1]',
      '[::ffff:a9fe:a9fe]',
    ]) {
      await expect(assertPublicHost(host)).rejects.toThrow(/off limits/);
    }
    await expect(assertPublicHost('93.184.215.14')).resolves.toBeUndefined();
  });

  it('reduces HTML to readable text', () => {
    expect(
      pageText('<style>x{}</style><h1>Hi&amp;bye</h1><script>evil()</script><p>there</p>'),
    ).toBe('Hi&bye there');
  });
});
