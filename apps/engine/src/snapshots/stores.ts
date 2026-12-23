import type { Db } from '../db/database.js';
import { addedFolder } from '../projects/added-folders.js';
import { SESSIONS, sessionPath } from '../projects/paths.js';

/** The files one snapshot store keeps. */
export interface StoreFiles {
  /** The folder its paths are relative to. */
  root: string;
  /** The only folder in `root` it keeps, if not all of it. */
  only?: string;
  /** A folder in `root` it leaves to other stores. */
  except?: string;
}

/**
 * What the store with this key keeps: a project but for its chats' folders, one chat's folder, or
 * a folder a project added. A chat with a huge folder then costs no other chat its undo, or its
 * time (TP-315). Undefined while it can't be reached.
 */
export async function storeFiles(
  db: Db,
  projectRoot: (projectId: string) => string,
  key: string,
): Promise<StoreFiles | undefined> {
  const project = await db.kysely
    .selectFrom('projects')
    .select('id')
    .where('id', '=', key)
    .executeTakeFirst();
  if (project) return { root: projectRoot(project.id), except: SESSIONS };
  const chat = await db.kysely
    .selectFrom('sessions')
    .select('project_id')
    .where('id', '=', key)
    .executeTakeFirst();
  if (chat) return { root: projectRoot(chat.project_id), only: sessionPath(key) };
  const folder = await addedFolder(db, key);
  return folder === undefined ? undefined : { root: folder };
}

/** Whether a store's key is still a project, a chat or an added folder. */
export async function storeKnown(db: Db, key: string): Promise<boolean> {
  const found = await Promise.all(
    (['projects', 'sessions', 'project_folders'] as const).map((table) =>
      db.kysely.selectFrom(table).select('id').where('id', '=', key).executeTakeFirst(),
    ),
  );
  return found.some((row) => row !== undefined);
}
