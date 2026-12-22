import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

export interface StaticFile {
  body: Buffer;
  type: string;
  /** Hashed build assets never change; everything else is revalidated. */
  immutable: boolean;
}

/**
 * The web UI build, as a single-page app: unknown paths get `index.html` so client routes work.
 * Paths are resolved inside `root`, never outside it.
 */
export function staticUi(root: string): (urlPath: string) => Promise<StaticFile | undefined> {
  const base = resolve(root);
  const read = async (path: string): Promise<StaticFile | undefined> => {
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile()) return undefined;
    return {
      body: await readFile(path),
      type: TYPES[extname(path)] ?? 'application/octet-stream',
      immutable: path.includes(`${sep}_nuxt${sep}`),
    };
  };
  return async (urlPath) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(urlPath);
    } catch {
      return undefined;
    }
    const target = resolve(join(base, decoded));
    if (target !== base && !target.startsWith(base + sep)) return undefined;
    return (await read(target)) ?? (extname(target) ? undefined : read(join(base, 'index.html')));
  };
}
