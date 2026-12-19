import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

/** Why git skips a config file. */
const UNREADABLE = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EISDIR', 'ELOOP']);

/** Settings in a git config that name another file git reads. */
const FILE_SETTING = /^\s*(path|excludesfile|attributesfile)\s*=\s*(.+?)\s*$/i;

/**
 * Files the user's global git config has git read besides itself: what it includes (often
 * `~/.gitconfig.local`) and its ignore and attributes files. Git stops at one it can't read, so
 * the sandbox has to allow them.
 */
export async function gitConfigFiles(home: string): Promise<string[]> {
  const found = new Set<string>();
  const visit = async (file: string, depth: number): Promise<void> => {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      // Not there, or not readable: git skips it too.
      if (error instanceof Error && 'code' in error && UNREADABLE.has(String(error.code))) return;
      throw error;
    }
    let section = '';
    for (const line of text.split('\n')) {
      const header = /^\s*\[([^\]]+)\]/.exec(line);
      if (header?.[1]) section = header[1].trim().toLowerCase();
      const setting = FILE_SETTING.exec(line);
      if (!setting?.[1] || !setting[2]) continue;
      const name = setting[1].toLowerCase();
      const isInclude = name === 'path' && section.startsWith('include');
      if (!isInclude && !(section === 'core' && name !== 'path')) continue;
      const value = setting[2].replace(/^"(.*)"$/, '$1');
      const path = value.startsWith('~/')
        ? join(home, value.slice(2))
        : isAbsolute(value)
          ? value
          : join(dirname(file), value);
      if (found.has(path)) continue;
      found.add(path);
      if (isInclude && depth < 3) await visit(path, depth + 1);
    }
  };
  await visit(join(home, '.gitconfig'), 0);
  await visit(join(home, '.config', 'git', 'config'), 0);
  return [...found];
}
