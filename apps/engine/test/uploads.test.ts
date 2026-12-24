import { mkdtemp, readdir, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_UPLOAD_BYTES } from '@tippi/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Uploads } from '../src/phones/uploads.js';

const ID = '4d6f1a52-8f6e-4c43-9a51-6f0f3a1c2b3d';
const OTHER = '0b2c3d4e-5f60-4172-8394-a5b6c7d8e9f0';

describe('files that come in pieces', () => {
  let folder: string;
  let now: number;
  let uploads: Uploads;
  const attachment = (content: Buffer) => ({
    name: 'a.txt',
    path: 'uploads/a.txt',
    mediaType: 'text/plain',
    size: content.length,
  });
  const open = () => new Uploads(folder, { now: () => now });

  beforeEach(async () => {
    folder = join(await mkdtemp(join(tmpdir(), 'tippi-uploads-')), 'uploads');
    now = Date.now();
    uploads = open();
  });

  it('puts them together, whichever piece comes twice, also after a restart', async () => {
    expect(await uploads.progress(ID)).toEqual({ size: 0 });
    expect(await uploads.add(ID, 0, Buffer.from('one '))).toEqual({ size: 4 });
    expect(await uploads.add(ID, 4, Buffer.from('two '))).toEqual({ size: 8 });
    uploads = open();
    expect(await uploads.progress(ID)).toEqual({ size: 8 });
    expect(await uploads.add(ID, 4, Buffer.from('two '))).toEqual({ size: 8 });
    expect(await uploads.add(ID, 0, Buffer.from('one '))).toEqual({ size: 8 });
    await uploads.add(ID, 8, Buffer.from('three'));
    const keep = vi.fn(async (content: Buffer) => attachment(content));
    await uploads.attach(ID, keep);
    expect(String(keep.mock.calls[0]?.[0])).toBe('one two three');
    expect(await readdir(folder)).toEqual([`${ID}.json`]);
  });

  it('never leaves a hole', async () => {
    await uploads.add(ID, 0, Buffer.from('one'));
    await expect(uploads.add(ID, 4, Buffer.from('two'))).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(await uploads.progress(ID)).toEqual({ size: 3 });
  });

  it('attaches a file once, however often it is asked', async () => {
    await uploads.add(ID, 0, Buffer.from('one'));
    const keep = vi.fn(async (content: Buffer) => attachment(content));
    const both = await Promise.all([uploads.attach(ID, keep), uploads.attach(ID, keep)]);
    expect(keep).toHaveBeenCalledOnce();
    expect(both[1]).toEqual(both[0]);
    expect(await uploads.progress(ID)).toEqual({ size: 3, attachment: both[0] });
    // A piece that was repeated late starts nothing anew, and nor does asking after a restart.
    uploads = open();
    await uploads.add(ID, 0, Buffer.from('one'));
    expect(await uploads.attach(ID, keep)).toEqual(both[0]);
    expect(keep).toHaveBeenCalledOnce();
    expect(await readdir(folder)).toEqual([`${ID}.json`]);
    await expect(uploads.attach(OTHER, keep)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('keeps a file that could not be attached', async () => {
    await uploads.add(ID, 0, Buffer.from('one'));
    const failing = uploads.attach(ID, () => Promise.reject(new Error('The chat moved')));
    await expect(failing).rejects.toThrow('The chat moved');
    expect((await uploads.attach(ID, async (content) => attachment(content))).size).toBe(3);
  });

  it('takes 50 MB and no more', async () => {
    await uploads.add(ID, 0, Buffer.alloc(MAX_UPLOAD_BYTES - 1));
    const tooMuch = uploads.add(ID, MAX_UPLOAD_BYTES - 1, Buffer.alloc(2));
    await expect(tooMuch).rejects.toMatchObject({ code: 'too-large' });
    expect((await uploads.add(ID, MAX_UPLOAD_BYTES - 1, Buffer.alloc(1))).size).toBe(
      MAX_UPLOAD_BYTES,
    );
  });

  it('deletes after a day what nobody attached, also if nothing else comes', async () => {
    await uploads.add(ID, 0, Buffer.from('one'));
    now += 25 * 60 * 60 * 1000;
    uploads.start();
    await vi.waitFor(async () => expect(await readdir(folder)).toEqual([]));
    uploads.stop();
  });

  it('starts over when the rest comes after a day', async () => {
    await uploads.add(ID, 0, Buffer.from('one'));
    now += 25 * 60 * 60 * 1000;
    await expect(uploads.add(ID, 3, Buffer.from('two'))).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(await uploads.add(ID, 0, Buffer.from('one'))).toEqual({ size: 3 });
  });

  it('keeps at most 1 GB', async () => {
    await uploads.add(ID, 0, Buffer.from('one'));
    await truncate(join(folder, ID), 1024 * 1024 * 1024);
    await expect(uploads.add(OTHER, 0, Buffer.from('two'))).rejects.toMatchObject({
      code: 'too-large',
    });
  });
});
