// Prints the Ed25519 signature (base64) of a file, for the update feed: Sparkle's
// sparkle:edSignature on the disk image, and the engine manifest's signature. It refuses a key
// whose public half is not the one the apps trust, so a wrong secret never reaches the feed.
//
//   SIGNING_KEY=<base64 32-byte seed> PUBLIC_KEY=<base64 32-byte key> node sign-update.mjs <file>
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const seed = Buffer.from(process.env.SIGNING_KEY ?? '', 'base64');
const trusted = process.env.PUBLIC_KEY ?? '';
const file = process.argv[2];
if (seed.length !== 32 || !trusted || !file) {
  console.error(
    'usage: SIGNING_KEY=<base64 32-byte seed> PUBLIC_KEY=<base64 32-byte key> node sign-update.mjs <file>',
  );
  process.exit(1);
}
// PKCS#8 wrapping of a raw Ed25519 seed.
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const key = createPrivateKey({
  key: Buffer.concat([PKCS8_PREFIX, seed]),
  format: 'der',
  type: 'pkcs8',
});
// The raw public key is the last 32 bytes of its SPKI encoding.
const derived = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32);
if (derived.toString('base64') !== trusted) {
  console.error('The signing key does not match the public key the apps trust');
  process.exit(1);
}
process.stdout.write(sign(null, readFileSync(file), key).toString('base64'));
