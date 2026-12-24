import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { Duplex, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { TAR } from './platform.js';

/**
 * Unpacks a tar archive from a stream, passed through `decoders` on the way. tar stops reading at
 * the archive's end, often before the padding after it is written, so a broken pipe is no failure:
 * tar's own exit code says whether it got everything.
 */
export async function untar(
  args: string[],
  archive: Readable,
  ...decoders: Duplex[]
): Promise<void> {
  const tar = spawn(TAR, ['-x', '-f', '-', ...args], { stdio: ['pipe', 'ignore', 'ignore'] });
  const written = pipeline([archive, ...decoders, tar.stdin]).then(
    () => undefined,
    (error: unknown) => error,
  );
  const [code] = await once(tar, 'close');
  const cause = await written;
  if (code !== 0) throw new Error(`tar ended with ${code}`, { cause });
}
