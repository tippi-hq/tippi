import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import type { WebUiFile } from '@tippi/protocol';

/**
 * The UI talks only to its own engine: no fonts, icons or scripts from anywhere else. The one
 * outside source is app logos, from logo.dev and the tippi Registry, images only. Nuxt's small inline boot scripts need
 * 'unsafe-inline'.
 */
export const UI_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://img.logo.dev https://cdn.tippi.dev",
  // Fonts inside a Word file being previewed.
  "font-src 'self' data:",
  // WebKit (the Mac and iOS shells) does not count ws: as 'self', so loopback sockets are named.
  "connect-src 'self' ws://127.0.0.1:* ws://localhost:*",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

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
      type: typeOf(path),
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

/** Every file of the web UI build, so that a phone can keep a copy and check it (RLY-6). */
export async function webUiFiles(root: string): Promise<WebUiFile[]> {
  const base = resolve(root);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  const paths = entries
    .filter((entry) => entry.isFile())
    .map((each) => join(each.parentPath, each.name));
  const files: WebUiFile[] = [];
  for (const path of paths.sort()) {
    const body = await readFile(path);
    files.push({
      path: `/${relative(base, path).split(sep).join('/')}`,
      type: typeOf(path),
      size: body.length,
      sha256: createHash('sha256').update(body).digest('hex'),
    });
  }
  return files;
}

function typeOf(path: string): string {
  return TYPES[extname(path)] ?? 'application/octet-stream';
}
