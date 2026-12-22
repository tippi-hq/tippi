import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';
import type { Session } from '@tippi/protocol';
import type { Artifacts } from './artifacts.js';
import { isMissing } from './files.js';
import { artifactsPath } from './paths.js';
import { ProjectError } from './project-error.js';

/**
 * Copy a chat's artifacts, every version, into a new folder named after the chat inside `folder`,
 * which the user picked. Nothing there is written over. Returns the new folder's path.
 */
export async function exportArtifacts(
  artifacts: Pick<Artifacts, 'list' | 'read'>,
  tenantId: string,
  session: Pick<Session, 'id' | 'projectId' | 'title'>,
  folder: string,
  /** The chat's own folder on disk, which goes when the chat is deleted. */
  chatFolder: string,
): Promise<string> {
  const info = isAbsolute(folder)
    ? await stat(folder).catch((error: unknown) => {
        if (isMissing(error)) return undefined;
        throw error;
      })
    : undefined;
  if (!info?.isDirectory()) throw new ProjectError(`There is no folder ${folder}`, 'conflict');
  const doomed = await realpath(chatFolder).catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (doomed && `${await realpath(folder)}${sep}`.startsWith(`${doomed}${sep}`)) {
    throw new ProjectError('That folder is deleted with the chat. Pick another one.', 'conflict');
  }
  const target = await newFolder(folder, folderName(session.title));
  const inChat = `${artifactsPath(session.id)}/`;
  for (const artifact of await artifacts.list(tenantId, { sessionId: session.id })) {
    for (const { id, file } of artifact.versions) {
      const { content } = await artifacts.read(tenantId, session.projectId, id);
      const to = join(target, file.slice(inChat.length));
      await mkdir(dirname(to), { recursive: true });
      await writeFile(to, content, { flag: 'wx' });
    }
  }
  return target;
}

/** The chat's title as a folder name: no path separators, no leading dot. */
function folderName(title: string): string {
  const name = title
    .replace(/[\s/\\:\p{Cc}]+/gu, ' ')
    .replace(/^[.\s]+/, '')
    .trim();
  return [...name].slice(0, 60).join('').trim() || 'Artifacts';
}

async function newFolder(parent: string, name: string): Promise<string> {
  for (let copy = 1; ; copy++) {
    const path = join(parent, copy === 1 ? name : `${name} ${copy}`);
    try {
      await mkdir(path);
      return path;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
  }
}
