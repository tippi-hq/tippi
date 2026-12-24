import { Attachment } from '@tippi/protocol';
import { z } from 'zod';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import { type Tx, transaction } from '../db/transaction.js';
import { log } from '../log.js';
import { digest } from './artifacts.js';
import { ProjectFileMissingError, type ProjectFiles, VERSIONS } from './files.js';
import { artifactsPath } from './paths.js';

const OLD = 'artifacts/';
const Attachments = z.array(Attachment);

interface OldVersion {
  id: string;
  tenant_id: string;
  project_id: string;
  path: string;
  version: number;
  sha256: string;
  /** The chat of the task that wrote it, if that chat is still there. */
  chat: string | null;
}

/**
 * Move artifacts from the old project-level `artifacts/` folder into the chat that made them,
 * with every version (TP-310). Runs at each start; once moved there is nothing left to do. A
 * file more than one chat wrote, or that has no versions, stays there as an ordinary project
 * file. The new files are written first and the old one goes last, so nothing is lost if the
 * engine stops midway: the next start does that artifact again.
 */
export async function moveOldArtifacts(db: Db, files: ProjectFiles): Promise<void> {
  const rows: OldVersion[] = await db.kysely
    .selectFrom('artifact_versions as v')
    .leftJoin('tasks as t', 't.id', 'v.task_id')
    .leftJoin('sessions as s', 's.id', 't.session_id')
    .select(['v.id', 'v.tenant_id', 'v.project_id', 'v.path', 'v.version', 'v.sha256'])
    .select('s.id as chat')
    .where('v.session_id', 'is', null)
    .where('v.path', 'like', `${OLD}%`)
    .orderBy('v.version')
    .execute();
  const byArtifact = Map.groupBy(rows, (row) => `${row.project_id}/${row.path}`);
  const movable = [...byArtifact.values()];
  let moved = 0;
  for (const versions of movable) {
    const first = versions[0];
    const chat = first?.chat;
    if (!first || !chat || versions.some((version) => version.chat !== chat)) continue;
    try {
      await moveOne(db, files, chat, versions, await namesTaken(db, chat, movable, versions));
      moved += 1;
    } catch (error) {
      // One that can't move stays where it was, and must not keep the engine from starting.
      log.error('artifacts.move_failed', error, { projectId: first.project_id, id: first.id });
    }
  }
  if (moved > 0) log.info('artifacts.moved', { count: moved });
}

/** Names in the chat's artifacts folder that are, or are about to be, another artifact's. */
async function namesTaken(db: Db, chat: string, all: OldVersion[][], moving: OldVersion[]) {
  const there = await db.kysely
    .selectFrom('artifact_versions')
    .select('file')
    .where('session_id', '=', chat)
    .execute();
  const coming = all.flatMap(([first]) =>
    first?.chat === chat && first !== moving[0] ? [newPath(chat, first.path)] : [],
  );
  return new Set([...there.map((row) => row.file), ...coming].map((name) => name.toLowerCase()));
}

const newPath = (chat: string, old: string) => `${artifactsPath(chat)}/${old.slice(OLD.length)}`;

async function moveOne(
  db: Db,
  files: ProjectFiles,
  chat: string,
  versions: OldVersion[],
  taken: Set<string>,
) {
  const [first] = versions;
  const latest = versions.at(-1);
  if (!first || !latest) return;
  const { project_id: projectId, path: oldPath } = first;
  const wanted = newPath(chat, oldPath);
  const dot = wanted.lastIndexOf('.');
  const end = dot > wanted.lastIndexOf('/') ? dot : wanted.length;
  const placed: { id: string; file: string }[] = [];
  for (const { id, version, sha256 } of versions) {
    const stem = placed.length === 0 ? wanted.slice(0, end) : `${wanted.slice(0, end)} v${version}`;
    let file = `${stem}${wanted.slice(end)}`;
    for (let copy = 1; !(await isFree(files, projectId, file, sha256, taken)); copy++) {
      file = `${stem} (${copy})${wanted.slice(end)}`;
    }
    taken.add(file.toLowerCase());
    placed.push({ id, file });
    const { content } = await files.readInternal(projectId, `${VERSIONS}/${id}`);
    await files.write(projectId, file, content);
  }
  const path = placed[0]?.file ?? wanted;
  await transaction(db, async (tx) => {
    for (const { id, file } of placed) {
      await tx.db
        .updateTable('artifact_versions')
        .set({ session_id: chat, path, file })
        .where('id', '=', id)
        .execute();
    }
    await relink(tx, first.tenant_id, chat, oldPath, path);
  });
  // Changed since its last version, by a command: that content has no copy, so it stays.
  const old = await files.read(projectId, oldPath).catch((error: unknown) => {
    if (error instanceof ProjectFileMissingError) return undefined;
    throw error;
  });
  if (old && digest(old) === latest.sha256) await files.remove(projectId, oldPath);
}

/** No file has the name, but for this version's own from a move that was cut short. */
async function isFree(
  files: ProjectFiles,
  projectId: string,
  file: string,
  sha256: string,
  taken: ReadonlySet<string>,
): Promise<boolean> {
  if (taken.has(file.toLowerCase())) return false;
  if (!(await files.has(projectId, file))) return true;
  return digest(await files.read(projectId, file)) === sha256;
}

/** The chat's replies name the file where it is now. */
async function relink(tx: Tx, tenantId: string, chat: string, from: string, to: string) {
  const messages = await tx.db
    .selectFrom('messages')
    .select(['id', 'attachments'])
    .where('tenant_id', '=', tenantId)
    .where('session_id', '=', chat)
    .where('attachments', '!=', '[]')
    .execute();
  for (const message of messages) {
    const attachments = parseJson(Attachments, message.attachments, 'messages.attachments');
    if (!attachments.some((file) => file.path === from)) continue;
    const next = attachments.map((file) => (file.path === from ? { ...file, path: to } : file));
    await tx.db
      .updateTable('messages')
      .set({ attachments: JSON.stringify(next) })
      .where('id', '=', message.id)
      .execute();
  }
}
