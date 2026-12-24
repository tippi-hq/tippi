// Makes the engine trust a throwaway key in place of tippi's, to test updates before building it.
// Prints SIGNING_KEY and PUBLIC_KEY, as for sign-update.mjs.
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const last32 = (key, type) => key.export({ format: 'der', type }).subarray(-32).toString('base64');
const trusted = last32(publicKey, 'spki');
const file = new URL('../src/updates/feed.ts', import.meta.url);
const source = readFileSync(file, 'utf8');
const changed = source.replace(/(UPDATE_KEY = ')(.+)(')/, `$1${trusted}$3`);
if (changed === source) throw new Error('No update key in feed.ts');
writeFileSync(file, changed);
console.log(`SIGNING_KEY=${last32(privateKey, 'pkcs8')}`);
console.log(`PUBLIC_KEY=${trusted}`);
