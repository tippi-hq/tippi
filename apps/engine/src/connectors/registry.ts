import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { RegistryConnector, RegistryList } from '@tippi/protocol';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import { log } from '../log.js';
import { ConnectorError } from './connector-error.js';

/** The tippi Registry's published list (CON-6). */
export const REGISTRY_URL = 'https://cdn.tippi.dev/registry/v1/index.json';

/** As long as the CDN keeps it. */
const FRESH_MS = 5 * 60_000;
const TIMEOUT_MS = 10_000;

/**
 * Servers whose sign-in tippi can't use yet: they take only apps they know, or ones that publish a
 * page about themselves, or their sign-in is set up wrong. Left out, rather than offered to fail,
 * unless their entry has headers: those take a key instead.
 */
const NO_SIGN_IN_YET = new Set([
  'bill',
  'bitrise',
  'checkout-com',
  'crunchbase',
  'dovetail',
  'elastic',
  'electricity-maps',
  'elevenlabs',
  'excalidraw-plus',
  'financial-modeling-prep',
  'github',
  'leonardo-ai',
  'rippling',
  'tableau',
  'wise',
]);

const PLACEHOLDER = /\{inputs\.(\w+)\}/g;

/** An entry with what only the engine needs: where the server is and what each request carries. */
const HostedEntry = RegistryConnector.extend({
  url: z.url({ protocol: /^https$/ }).optional(),
  /** Instead of `url`, for a server with an address per data centre, say. */
  urlTemplate: z.string().startsWith('https://').optional(),
  headers: z.record(z.string(), z.string()).optional(),
}).refine(({ url, urlTemplate, inputs }) => {
  if (urlTemplate === undefined) return url !== undefined;
  // Only a listed choice may decide which server gets the user's sign-in, never what they type.
  const isChoice = (id: string | undefined) =>
    inputs?.some((input) => input.id === id && input.options) ?? false;
  const used = [...urlTemplate.matchAll(PLACEHOLDER)];
  const isFilled = !/[{}]/.test(urlTemplate.replace(PLACEHOLDER, ''));
  return url === undefined && used.length > 0 && isFilled && used.every(([, id]) => isChoice(id));
});
type HostedEntry = z.infer<typeof HostedEntry>;

const Index = z.object({
  schemaVersion: z.literal(1),
  categories: RegistryList.shape.categories,
  connectors: z.array(z.unknown()),
});

interface Loaded {
  categories: RegistryList['categories'];
  entries: HostedEntry[];
}

export class RegistryError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RegistryError';
  }
}

export interface RegistryDeps {
  url: string;
  /** Where the last good list is kept, for when the CDN can't be reached. */
  file: string;
  clock: Clock;
  /** Tests pass a fake CDN. */
  fetch?: typeof fetch;
}

/** The tippi Registry: ready-made MCP servers, fetched so new ones appear without an update. */
export class Registry {
  #loaded: { list: Loaded; at: number } | undefined;
  #loading: Promise<Loaded> | undefined;

  constructor(private readonly deps: RegistryDeps) {}

  async list(): Promise<RegistryList> {
    const { categories, entries } = await this.#load();
    // Parsing drops the URL and headers, which the page has no use for.
    return RegistryList.parse({ categories, connectors: entries });
  }

  async entry(id: string): Promise<HostedEntry | undefined> {
    return (await this.#load()).entries.find((entry) => entry.id === id);
  }

  #load(): Promise<Loaded> {
    if (this.#loaded && this.deps.clock.now() - this.#loaded.at < FRESH_MS) {
      return Promise.resolve(this.#loaded.list);
    }
    this.#loading ??= this.#refresh().finally(() => {
      this.#loading = undefined;
    });
    return this.#loading;
  }

  async #refresh(): Promise<Loaded> {
    let list: Loaded;
    try {
      const text = await this.#download();
      list = parseIndex(text);
      await this.#keep(text);
    } catch (error) {
      log.warn('registry.unreachable', { error: error instanceof Error ? error.name : 'unknown' });
      list = this.#loaded?.list ?? (await this.#kept(error));
    }
    // After a failure too, so an offline computer isn't kept waiting each time.
    this.#loaded = { list, at: this.deps.clock.now() };
    return list;
  }

  async #download(): Promise<string> {
    const response = await (this.deps.fetch ?? fetch)(this.deps.url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new RegistryError(`The registry answered ${response.status}`);
    return response.text();
  }

  /** Written beside and moved into place, so a crash can't leave half a list. */
  async #keep(text: string): Promise<void> {
    const partial = `${this.deps.file}.partial`;
    try {
      await mkdir(dirname(this.deps.file), { recursive: true });
      await writeFile(partial, text);
      await rename(partial, this.deps.file);
    } catch (error) {
      log.error('registry.not_kept', error);
    }
  }

  async #kept(cause: unknown): Promise<Loaded> {
    try {
      return parseIndex(await readFile(this.deps.file, 'utf8'));
    } catch {
      // No copy to fall back on: why the download failed is what matters.
      throw new RegistryError('Could not load the list of ready-made connectors', { cause });
    }
  }
}

/** One entry this version can't read is left out; it doesn't take the others with it. */
function parseIndex(text: string): Loaded {
  const { categories, connectors } = Index.parse(JSON.parse(text));
  const entries = connectors.flatMap((each) => {
    // Servers that run on this computer have a `package` instead of a `url`, and aren't offered yet.
    const parsed = HostedEntry.safeParse(each);
    if (!parsed.success) return [];
    const { id, headers } = parsed.data;
    return headers || !NO_SIGN_IN_YET.has(id) ? [parsed.data] : [];
  });
  return { categories, entries };
}

/** The entry's URL and headers, with the user's answers in place of each `{inputs.<id>}`. */
export function requestFor(
  entry: Pick<HostedEntry, 'url' | 'urlTemplate' | 'headers' | 'inputs'>,
  inputs: Record<string, string>,
): { url: string; headers: Record<string, string> } {
  const answers = new Map(Object.entries(inputs));
  for (const { id, label, options } of entry.inputs ?? []) {
    const answer = answers.get(id);
    if (!answer) throw new ConnectorError(`${label} is needed`, 'invalid');
    if (options && !options.some((option) => option.value === answer)) {
      throw new ConnectorError(`${label} has to be one of the choices`, 'invalid');
    }
  }
  const fill = (template: string) =>
    template.replace(PLACEHOLDER, (_match, id: string) => answers.get(id) ?? '');
  const url = entry.url ?? fill(entry.urlTemplate ?? '');
  if (!URL.canParse(url)) throw new ConnectorError('That choice has no valid address', 'invalid');
  return {
    url,
    headers: Object.fromEntries(
      Object.entries(entry.headers ?? {}).map(([name, template]) => [name, fill(template)]),
    ),
  };
}
