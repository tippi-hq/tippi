import { glob, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

/** Why ssh skips an included file. */
const UNREADABLE = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EISDIR', 'ELOOP']);
const INCLUDE = /^\s*include\s*=?\s*(.+?)\s*$/i;

/**
 * Files the user's ssh config includes (`Include`, which OrbStack and Colima add): ssh stops at
 * one it can't read, so the sandbox has to allow them. A file holding a private key is never
 * one of them, even when a pattern matches it.
 */
export async function sshConfigFiles(home: string): Promise<string[]> {
  const found = new Set<string>();
  const visit = async (text: string, depth: number): Promise<void> => {
    for (const line of text.split('\n')) {
      const include = INCLUDE.exec(line)?.[1];
      if (!include) continue;
      // Several patterns, maybe quoted; relative ones are in ~/.ssh.
      for (const pattern of include.match(/"[^"]*"|\S+/g) ?? []) {
        const path = pattern.replace(/^"(.*)"$/, '$1');
        const absolute = path.startsWith('~/')
          ? join(home, path.slice(2))
          : isAbsolute(path)
            ? path
            : join(home, '.ssh', path);
        for await (const file of glob(absolute)) {
          if (found.has(file)) continue;
          const content = await readText(file);
          if (content === undefined || content.includes('PRIVATE KEY')) continue;
          found.add(file);
          if (depth < 3) await visit(content, depth + 1);
        }
      }
    }
  };
  const config = await readText(join(home, '.ssh', 'config'));
  if (config !== undefined) await visit(config, 0);
  return [...found];
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && UNREADABLE.has(String(error.code))) {
      return undefined;
    }
    throw error;
  }
}
