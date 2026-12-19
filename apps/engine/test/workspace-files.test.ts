import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../src/clock.js';
import { loadConfig } from '../src/config.js';
import type { Db } from '../src/db/database.js';
import { Engine } from '../src/engine.js';
import { memoryKeychain } from '../src/secrets/keychain.js';
import { createServer } from '../src/server/server.js';
import {
  WorkspaceFileMissingError,
  WorkspaceFiles,
  WorkspacePathError,
} from '../src/workspaces/files.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';

describe.each(DATABASE_KINDS)('workspace files (%s)', (kind) => {
  let db: Db;
  let files: WorkspaceFiles;

  beforeAll(async () => {
    db = await freshDatabase(kind);
    files = new WorkspaceFiles(db, systemClock, mkdtempSync(join(tmpdir(), 'tippi-files-')));
  });

  afterAll(() => db.close());

  it('never resolves a path outside the workspace or into engine bookkeeping', () => {
    for (const path of ['../x', '/etc/passwd', 'a/../../x', '.tippi/versions/x', './a']) {
      expect(() => files.resolve('W1', path)).toThrow(WorkspacePathError);
    }
    expect(files.resolve('W1', 'shared/notes.md')).toMatch(/W1\/shared\/notes\.md$/);
  });

  it('keeps a version for each different write under artifacts/', async () => {
    const write = (text: string) =>
      files.write('t1', 'W1', 'artifacts/post.md', Buffer.from(text), 'TASK1');
    expect((await write('one')).version).toBe(1);
    expect((await write('one')).version).toBe(1);
    expect((await write('two')).version).toBe(2);
    expect((await files.write('t1', 'W1', 'shared/a.txt', Buffer.from('x'))).version).toBeNull();

    const versions = await files.versions('t1', 'W1', 'artifacts/post.md');
    expect(versions.map((version) => version.version)).toEqual([2, 1]);
    const first = versions.at(-1);
    if (!first) throw new Error('no versions');
    expect((await files.readVersion('t1', 'W1', first.id)).toString()).toBe('one');
    expect((await files.read('W1', 'artifacts/post.md')).toString()).toBe('two');
    expect(await files.artifactsOf('t1', 'TASK1')).toHaveLength(2);
    expect((await files.list('W1')).map((entry) => entry.name)).toEqual(['artifacts', 'shared']);
  });

  it('locates a file on disk, but never a folder, a symlink or a missing file', async () => {
    await files.write('t1', 'W2', 'artifacts/clip.mp4', Buffer.from('video'));
    const located = await files.location('W2', 'artifacts/clip.mp4');
    expect(located).toBe(await realpath(join(files.root('W2'), 'artifacts/clip.mp4')));

    const outside = mkdtempSync(join(tmpdir(), 'tippi-outside-'));
    writeFileSync(join(outside, 'secret.txt'), 'x');
    symlinkSync(join(outside, 'secret.txt'), join(files.root('W2'), 'link.txt'));
    symlinkSync(join(files.root('W2'), 'artifacts/clip.mp4'), join(files.root('W2'), 'alias.mp4'));
    symlinkSync(outside, join(files.root('W2'), 'away'));

    await expect(files.location('W2', 'link.txt')).rejects.toThrow(WorkspacePathError);
    await expect(files.location('W2', 'away/secret.txt')).rejects.toThrow(WorkspacePathError);
    // A link within the workspace is answered with the real file, never the link.
    expect(await files.location('W2', 'alias.mp4')).toBe(located);
    await expect(files.location('W2', 'artifacts')).rejects.toThrow(WorkspaceFileMissingError);
    await expect(files.location('W2', 'artifacts/gone.mp4')).rejects.toThrow(
      WorkspaceFileMissingError,
    );
    await expect(files.location('W2', '.tippi/versions')).rejects.toThrow(WorkspacePathError);
    rmSync(outside, { recursive: true });
  });
});

describe('file routes', () => {
  const PORT = 4998;
  const host = `127.0.0.1:${PORT}`;
  let engine: Engine;
  let app: Awaited<ReturnType<typeof createServer>>;

  beforeAll(async () => {
    const home = mkdtempSync(join(tmpdir(), 'tippi-files-api-'));
    engine = await Engine.open(loadConfig({ TIPPI_HOME: home, HOME: home }), {
      keychain: memoryKeychain(),
    });
    app = await createServer(engine, PORT);
    await app.listen(PORT, '127.0.0.1');
  });

  afterAll(async () => {
    await app.close();
    await engine.stop();
  });

  it('uploads an attachment, then serves it sandboxed', async () => {
    const headers = { host, authorization: `Bearer ${engine.config.token}` };
    const hired = await app.inject({
      method: 'POST',
      url: '/v1/agents',
      headers,
      payload: { roleId: 'content-writer' },
    });
    const { agent, session } = hired.json();
    const upload = await app.inject({
      method: 'POST',
      url: `/v1/sessions/${session.id}/uploads?name=${encodeURIComponent('../evil page.html')}`,
      headers: { ...headers, 'content-type': 'application/octet-stream' },
      payload: Buffer.from('<script>alert(1)</script>'),
    });
    expect(upload.statusCode).toBe(201);
    const attachment = upload.json();
    expect(attachment.path).toBe(`sessions/${session.id}/uploads/__evil page.html`);

    const served = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${agent.workspaceId}/content?path=${encodeURIComponent(attachment.path)}`,
      headers,
    });
    expect(served.body).toBe('<script>alert(1)</script>');
    expect(served.headers['content-type']).toMatch(/^text\/plain/);
    expect(served.headers['content-security-policy']).toContain('sandbox');

    const outside = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${agent.workspaceId}/content?path=..%2F..%2Fengine.db`,
      headers,
    });
    expect(outside.statusCode).toBe(400);

    const location = (path: string) =>
      app.inject({
        method: 'GET',
        url: `/v1/workspaces/${agent.workspaceId}/location?path=${encodeURIComponent(path)}`,
        headers,
      });
    const found = await location(attachment.path);
    expect(found.statusCode).toBe(200);
    expect(found.json().path).toBe(
      await realpath(engine.files.resolve(agent.workspaceId, attachment.path)),
    );
    expect((await location('../../engine.db')).statusCode).toBe(400);
    expect((await location('missing.txt')).statusCode).toBe(404);
  });
});
