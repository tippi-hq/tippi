import { expect, it } from 'vitest';
import { opensInViewer } from './file-types.js';

it('opens only types whose app just shows them', () => {
  for (const type of ['image/png', 'video/mp4', 'application/pdf', 'text/plain']) {
    expect(opensInViewer(type), type).toBe(true);
  }
  for (const type of [
    'image/svg+xml',
    'text/html',
    'application/x-shellscript',
    'application/x-desktop',
    'application/vnd.ms-excel',
    'application/octet-stream',
    '',
  ]) {
    expect(opensInViewer(type), type).toBe(false);
  }
});
