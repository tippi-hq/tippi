import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { newId } from './ids.js';

const Install = z.object({ installId: z.string(), tenantId: z.string() });
export type Install = z.infer<typeof Install>;

/** This install's identity, created on first run. Local data belongs to one tenant. */
export async function loadInstall(home: string): Promise<Install> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const file = join(home, 'install.json');
  try {
    return Install.parse(JSON.parse(await readFile(file, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('install.json is unreadable', { cause: error });
    }
  }
  const install = { installId: newId(), tenantId: newId() };
  await writeFile(file, JSON.stringify(install, null, 2), { mode: 0o600, flag: 'wx' });
  return install;
}
