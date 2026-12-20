import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { copyForUpload, safeName, saveDownload } from './transfers.js';

describe('safeName', () => {
  it('keeps a download to a plain name in the Downloads folder', () => {
    expect(safeName('../../.ssh/authorized_keys')).toBe('authorized_keys');
    expect(safeName('in\u0007voice:1.pdf')).toBe('in_voice_1.pdf');
    expect(safeName('..')).toBe('download');
    expect(safeName('  ')).toBe('download');
  });
});

describe('saveDownload', () => {
  const finished = (content: string) => {
    const file = join(mkdtempSync(join(tmpdir(), 'tippi-download-')), 'file');
    writeFileSync(file, content);
    return file;
  };

  it('saves under the site’s name, numbering it when that name is taken', async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'tippi-downloads-')));
    expect(await saveDownload(folder, 'invoice.pdf', finished('one'))).toBe('invoice.pdf');
    expect(await saveDownload(folder, 'invoice.pdf', finished('two'))).toBe('invoice (2).pdf');
    expect(readFileSync(join(folder, 'invoice (2).pdf'), 'utf8')).toBe('two');
  });

  it('never writes through a link left at the name, even one that leads nowhere yet', async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'tippi-downloads-')));
    const outside = join(mkdtempSync(join(tmpdir(), 'tippi-outside-')), 'planted');
    symlinkSync(outside, join(folder, 'invoice.pdf'));
    expect(await saveDownload(folder, 'invoice.pdf', finished('one'))).toBe('invoice (2).pdf');
    expect(existsSync(outside)).toBe(false);
  });

  it.runIf(process.platform === 'darwin')(
    'never writes through a folder swapped for a link after it was checked',
    async () => {
      const project = realpathSync(mkdtempSync(join(tmpdir(), 'tippi-project-')));
      const outside = mkdtempSync(join(tmpdir(), 'tippi-outside-'));
      symlinkSync(outside, join(project, 'Downloads'));
      await expect(
        saveDownload(join(project, 'Downloads'), 'invoice.pdf', finished('one')),
      ).rejects.toThrow();
      expect(readdirSync(outside)).toEqual([]);
    },
  );
});

describe('copyForUpload', () => {
  it('uploads a copy the project can’t change, in the engine’s own folder', async () => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'tippi-project-')));
    writeFileSync(join(project, 'cv.pdf'), 'mine');
    const into = join(mkdtempSync(join(tmpdir(), 'tippi-uploads-')), 'task-1');
    const copy = await copyForUpload(join(project, 'cv.pdf'), into);
    expect(copy.startsWith(into)).toBe(true);
    expect(copy.endsWith('/cv.pdf')).toBe(true);
    expect(readFileSync(copy, 'utf8')).toBe('mine');
  });

  it.runIf(process.platform === 'darwin')(
    'reads nothing through a file swapped for a link after it was checked',
    async () => {
      const project = realpathSync(mkdtempSync(join(tmpdir(), 'tippi-project-')));
      const secret = join(mkdtempSync(join(tmpdir(), 'tippi-outside-')), 'id_ed25519');
      writeFileSync(secret, 'private key');
      mkdirSync(join(project, 'docs'));
      symlinkSync(secret, join(project, 'docs', 'cv.pdf'));
      const into = join(mkdtempSync(join(tmpdir(), 'tippi-uploads-')), 'task-1');
      await expect(copyForUpload(join(project, 'docs', 'cv.pdf'), into)).rejects.toThrow();
    },
  );
});
