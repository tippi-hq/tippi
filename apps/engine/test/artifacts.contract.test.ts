import { mkdtempSync, readdirSync, renameSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { systemClock } from '../src/clock.js';
import type { Db } from '../src/db/database.js';
import { transaction } from '../src/db/transaction.js';
import { Artifacts } from '../src/projects/artifacts.js';
import { exportArtifacts } from '../src/projects/export-artifacts.js';
import { ProjectFiles } from '../src/projects/files.js';
import { DATABASE_KINDS, freshDatabase } from './databases.js';

const FOLDER = 'sessions/S1/artifacts';
const REPORT = `${FOLDER}/Report.md`;
const CHAT = {
  id: 'S1',
  tenant_id: 't1',
  project_id: 'W1',
  agent_id: 'A1',
  title: '../Q4: plan',
  created_at: 1,
  updated_at: 1,
  seen_at: 1,
  permission_mode: null,
  archived_at: null,
  unarchived_at: null,
};
const owner = { tenantId: 't1', projectId: 'W1', sessionId: 'S1', taskId: 'TASK1' };

describe.each(DATABASE_KINDS)('artifacts (%s)', (kind) => {
  let db: Db;
  let files: ProjectFiles;
  let artifacts: Artifacts;

  beforeEach(async () => {
    db = await freshDatabase(kind);
    await transaction(db, (tx) => tx.db.insertInto('sessions').values(CHAT).execute());
    files = new ProjectFiles(mkdtempSync(join(tmpdir(), 'tippi-artifacts-')));
    artifacts = new Artifacts(db, systemClock, files);
  });

  afterEach(() => db.close());

  const text = async (path: string) => (await files.read('W1', path)).toString();
  const names = async () => (await files.list('W1', FOLDER)).map((entry) => entry.name);
  const put = (path: string, content: string) => files.write('W1', path, Buffer.from(content));
  const made = async () =>
    (await artifacts.ofTask('t1', 'TASK1')).map(({ file, version }) => [file, version]);

  it('gives each different write its own file, and the first keeps the plain name', async () => {
    const write = (content: string) => artifacts.record(owner, REPORT, Buffer.from(content));
    expect((await write('one')).version).toBe(1);
    expect((await write('one')).version).toBe(1);
    expect(await write('two')).toMatchObject({
      path: REPORT,
      file: `${FOLDER}/Report v2.md`,
      version: 2,
    });
    expect(await text(REPORT)).toBe('one');
    expect(await text(`${FOLDER}/Report v2.md`)).toBe('two');
  });

  it('records what a command left, and puts back a version it wrote over', async () => {
    await put(REPORT, 'one');
    await put(`${FOLDER}/charts/burn.csv`, 'a,b');
    await artifacts.check(owner);
    await put(REPORT, 'two');
    await artifacts.check(owner);
    await put(`${FOLDER}/Report v2.md`, 'three');
    await artifacts.check(owner);
    await artifacts.check(owner);

    expect(await made()).toEqual([
      [`${FOLDER}/charts/burn.csv`, 1],
      [REPORT, 1],
      [`${FOLDER}/Report v2.md`, 2],
      [`${FOLDER}/Report v3.md`, 3],
    ]);
    expect(await text(REPORT)).toBe('one');
    expect(await text(`${FOLDER}/Report v2.md`)).toBe('two');
    expect(await text(`${FOLDER}/Report v3.md`)).toBe('three');
  });

  it('gives what a command wrote over a version its turn before a later write', async () => {
    await artifacts.record(owner, REPORT, Buffer.from('one'));
    await put(REPORT, 'two');
    await artifacts.record(owner, REPORT, Buffer.from('three'));
    await artifacts.check(owner);
    expect(await text(REPORT)).toBe('one');
    expect(await text(`${FOLDER}/Report v2.md`)).toBe('two');
    expect(await text(`${FOLDER}/Report v3.md`)).toBe('three');
    expect(await made()).toHaveLength(3);
  });

  it('keeps a file a command just left when a save takes its name', async () => {
    await put(REPORT, 'left by a command');
    await put('sessions/S1/Report.md', 'saved');
    const content = await files.read('W1', 'sessions/S1/Report.md');
    const saved = await artifacts.save(owner, 'sessions/S1/Report.md', content);
    expect(saved.version).toBe(2);
    expect(await text(REPORT)).toBe('left by a command');
    expect(await text(`${FOLDER}/Report v2.md`)).toBe('saved');
  });

  it('takes a name that differs only in case as the same artifact', async () => {
    await artifacts.record(owner, REPORT, Buffer.from('one'));
    const at = (name: string) => join(files.root('W1'), FOLDER, name);
    renameSync(at('Report.md'), at('report.md'));
    await put(`${FOLDER}/report.md`, 'two');
    await artifacts.check(owner);
    expect(await names()).toEqual(['Report v2.md', 'Report.md']);
    expect(await text(REPORT)).toBe('one');
    await artifacts.remove(owner, REPORT);
    await artifacts.check(owner);
    expect(await names()).toEqual([]);
  });

  it('finishes a check that stopped after the version was committed', async () => {
    await artifacts.record(owner, REPORT, Buffer.from('one'));
    await put(REPORT, 'two');
    vi.spyOn(files, 'write').mockRejectedValueOnce(new Error('killed'));
    await expect(artifacts.check(owner)).rejects.toThrow('killed');

    await artifacts.check(owner);
    expect(await names()).toEqual(['Report v2.md', 'Report.md']);
    expect(await text(REPORT)).toBe('one');
    expect(await text(`${FOLDER}/Report v2.md`)).toBe('two');
    expect(await made()).toHaveLength(2);
  });

  it('puts back a version its write never finished', async () => {
    await artifacts.record(owner, REPORT, Buffer.from('one'));
    vi.spyOn(files, 'write').mockRejectedValueOnce(new Error('disk full'));
    await expect(artifacts.record(owner, REPORT, Buffer.from('two'))).rejects.toThrow('disk full');
    await artifacts.check(owner);
    expect(await text(`${FOLDER}/Report v2.md`)).toBe('two');
    expect(await made()).toHaveLength(2);
  });

  it('saves nothing for a chat that moved or was deleted meanwhile', async () => {
    const move = artifacts.exclusive('S1', () =>
      transaction(db, (tx) => tx.db.updateTable('sessions').set({ project_id: 'W2' }).execute()),
    );
    const save = () => artifacts.save(owner, 'sessions/S1/a.csv', Buffer.from('a'));
    await expect(save()).rejects.toMatchObject({ code: 'conflict' });
    await move;
    await transaction(db, (tx) => tx.db.deleteFrom('sessions').execute());
    await expect(save()).rejects.toMatchObject({ code: 'not-found' });
    expect(await names()).toEqual([]);
  });

  it('takes the next version from a second save of a name, and leaves the original be', async () => {
    const working = 'sessions/S1/work/clean.csv';
    await put(working, 'a');
    const keep = async () => artifacts.save(owner, working, await files.read('W1', working));
    expect(await keep()).toMatchObject({ path: `${FOLDER}/clean.csv`, version: 1 });
    await put(working, 'b');
    expect(await text(`${FOLDER}/clean.csv`)).toBe('a');
    expect((await keep()).version).toBe(2);
    expect(await text(working)).toBe('b');
  });

  it('never writes a version over a file that has its name', async () => {
    await artifacts.record(owner, `${FOLDER}/Report v2.md`, Buffer.from('its own'));
    await artifacts.record(owner, REPORT, Buffer.from('one'));
    expect((await artifacts.record(owner, REPORT, Buffer.from('two'))).file).toBe(
      `${FOLDER}/Report v2 (1).md`,
    );
    expect(await text(`${FOLDER}/Report v2.md`)).toBe('its own');
  });

  it('leaves out links, hidden files and installed packages', async () => {
    await put('shared/secret.md', 'x');
    await put(`${FOLDER}/.DS_Store`, 'x');
    await put(`${FOLDER}/site/node_modules/a/index.js`, 'x');
    symlinkSync(join(files.root('W1'), 'shared/secret.md'), join(files.root('W1'), FOLDER, 'a.md'));
    await artifacts.check(owner);
    expect(await made()).toEqual([]);
  });

  it('deletes an artifact with every version, and a later file of its name starts over', async () => {
    await artifacts.record(owner, REPORT, Buffer.from('one'));
    await artifacts.record(owner, REPORT, Buffer.from('two'));
    await artifacts.record(owner, `${FOLDER}/other.md`, Buffer.from('other'));
    expect(await artifacts.remove(owner, REPORT)).toBe(true);
    expect(await artifacts.remove(owner, REPORT)).toBe(false);
    await artifacts.check(owner);
    expect(await names()).toEqual(['other.md']);
    expect(await made()).toEqual([[`${FOLDER}/other.md`, 1]]);
    expect((await artifacts.record(owner, REPORT, Buffer.from('new'))).version).toBe(1);
  });

  it('copies a chat’s artifacts out, into a folder of their own', async () => {
    await artifacts.record(owner, REPORT, Buffer.from('one'));
    await artifacts.record(owner, REPORT, Buffer.from('two'));
    const out = mkdtempSync(join(tmpdir(), 'tippi-out-'));
    const chatFolder = join(files.root('W1'), 'sessions/S1');
    const session = { id: 'S1', projectId: 'W1', title: '../Q4: plan' };
    const first = await exportArtifacts(artifacts, 't1', session, out, chatFolder);
    const second = await exportArtifacts(artifacts, 't1', session, out, chatFolder);
    expect(first).toBe(join(out, 'Q4 plan'));
    expect(second).toBe(join(out, 'Q4 plan 2'));
    expect(readdirSync(first).sort()).toEqual(['Report v2.md', 'Report.md']);
    await expect(exportArtifacts(artifacts, 't1', session, 'relative', chatFolder)).rejects.toThrow(
      'no folder',
    );
    // Deleted with the chat, so no place for a copy: not through a link either.
    symlinkSync(chatFolder, join(out, 'link'));
    for (const bad of [chatFolder, join(chatFolder, 'artifacts'), join(out, 'link')]) {
      await expect(exportArtifacts(artifacts, 't1', session, bad, chatFolder)).rejects.toThrow(
        'deleted with the chat',
      );
    }
  });

  it('forgets a deleted chat’s versions and their copies, and no other chat’s', async () => {
    const other = { ...owner, sessionId: 'S2', taskId: 'TASK2' };
    await transaction(db, (tx) =>
      tx.db
        .insertInto('sessions')
        .values({ ...CHAT, id: 'S2' })
        .execute(),
    );
    const gone = await artifacts.record(owner, REPORT, Buffer.from('one'));
    const kept = await artifacts.record(
      other,
      'sessions/S2/artifacts/Report.md',
      Buffer.from('two'),
    );
    const ids = await transaction(db, (tx) => artifacts.forget(tx, 't1', 'S1'));
    await artifacts.removeCopies('W1', ids);
    expect(ids).toEqual([gone.id]);
    await expect(files.readInternal('W1', `.tippi/versions/${gone.id}`)).rejects.toThrow('ENOENT');
    expect((await artifacts.read('t1', 'W1', kept.id)).content.toString()).toBe('two');
  });
});
