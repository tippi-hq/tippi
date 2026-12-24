import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import tls from 'node:tls';

/** How programs that bring their own secure connections are told which certificates to trust. */
const NAMES = ['SSL_CERT_FILE', 'GIT_SSL_CAINFO', 'CURL_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS'];

/**
 * The certificates this PC trusts, in a file: sandboxed programs can't ask Windows for them. A
 * company's own are among them, which its network may need. Settings the user made come first.
 */
export async function windowsCertificates(
  folder: string,
  set: Record<string, string>,
): Promise<Record<string, string>> {
  const trusted = new Set([
    ...tls.getCACertificates('bundled'),
    ...tls.getCACertificates('system'),
  ]);
  const file = join(folder, 'certificates.pem');
  await mkdir(folder, { recursive: true });
  await writeFile(file, [...trusted].join('\n'));
  return { ...Object.fromEntries(NAMES.map((name) => [name, file])), ...set };
}
