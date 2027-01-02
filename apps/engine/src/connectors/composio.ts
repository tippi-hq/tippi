import { type AuthConfig, type Toolkit, ToolkitSlug } from '@tippi/protocol';
import { z } from 'zod';
import { log } from '../log.js';

/** Composio's public API. The relay (RLY-3) will stand in for it through TIPPI_COMPOSIO_URL. */
export const COMPOSIO_URL = 'https://backend.composio.dev/api/v3';

const TIMEOUT_MS = 30_000;
const TOOLKIT_PAGE = 40;
/** The most Composio gives at once. */
const AUTH_CONFIG_PAGE = 200;
/** Tools offered per toolkit: Composio's "important" ones, so the model isn't flooded. */
export const TOOLS_PER_TOOLKIT = 30;

export class ComposioError extends Error {
  constructor(
    message: string,
    readonly status: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ComposioError';
  }
}

const ErrorBody = z.object({ error: z.object({ message: z.string() }) });
const Page = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item) });

const ToolkitItem = z.object({
  slug: z.string(),
  name: z.string(),
  meta: z
    .object({
      description: z.string().nullish(),
      categories: z.array(z.object({ name: z.string() })).nullish(),
    })
    .optional(),
  composio_managed_auth_schemes: z.array(z.string()).optional(),
});
const AuthConfigItem = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  is_composio_managed: z.boolean().nullish(),
  toolkit: z.object({ slug: z.string() }),
});
const AuthConfigPage = Page(AuthConfigItem).extend({ next_cursor: z.string().nullish() });
const CreatedAuthConfig = z.object({ auth_config: z.object({ id: z.string() }) });
const Link = z.object({ redirect_url: z.url(), connected_account_id: z.string() });
const Account = z.object({ id: z.string(), status: z.string() });
const ToolItem = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string().nullish(),
  input_parameters: z.record(z.string(), z.unknown()),
  tags: z.array(z.string()).nullish(),
  scopes: z.array(z.string()).nullish(),
  version: z.string().nullish(),
});
export type ComposioTool = z.infer<typeof ToolItem>;
const Execution = z.object({
  data: z.unknown(),
  successful: z.boolean(),
  error: z.string().nullish(),
});

/** An auth config the user set up in Composio themselves. */
export type OwnAuthConfig = AuthConfig & { toolkit: string };

export interface ComposioOptions {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
}

/** A thin client for Composio's REST API (v3). Every response is validated before use. */
export class ComposioClient {
  readonly #fetch: typeof fetch;

  constructor(private readonly options: ComposioOptions) {
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /** A cheap authenticated call: fails with 401 when the key is wrong. */
  async check(): Promise<void> {
    await this.#request(Page(AuthConfigItem), 'GET', '/auth_configs', { limit: '1' });
  }

  /**
   * Toolkits a user can sign in to, with Composio's own OAuth apps or an auth config of theirs,
   * most used first. Those with their own auth config are there however little used they are.
   */
  async toolkits(search: string | undefined): Promise<Toolkit[]> {
    const [page, { custom }] = await Promise.all([
      this.#request(Page(ToolkitItem), 'GET', '/toolkits', {
        limit: String(TOOLKIT_PAGE),
        sort_by: 'usage',
        ...(search ? { search } : {}),
      }),
      this.authConfigs(),
    ]);
    const own = new Set(custom.map((config) => config.toolkit).filter(isConnectable));
    const listed = page.items.filter(
      ({ slug, composio_managed_auth_schemes: managed = [] }) =>
        own.has(slug) || (managed.length > 0 && isConnectable(slug)),
    );
    for (const { slug } of page.items) own.delete(slug);
    const others = await Promise.all([...own].map((slug) => this.#ownToolkit(slug)));
    const found = others
      .filter((item) => item !== undefined)
      .filter((item) => matches(item, search));
    return [...listed, ...found].map((item) => ({
      slug: item.slug,
      name: item.name,
      description: item.meta?.description ?? '',
      categories: item.meta?.categories?.map((category) => categoryId(category.name)),
    }));
  }

  async toolkitName(slug: string): Promise<string> {
    return (await this.#toolkit(slug)).name;
  }

  #toolkit(slug: string) {
    return this.#request(ToolkitItem, 'GET', `/toolkits/${encodeURIComponent(slug)}`);
  }

  /** Undefined if Composio can't say, as for a toolkit it has dropped: that must not hide the rest. */
  async #ownToolkit(slug: string) {
    try {
      return await this.#toolkit(slug);
    } catch (error) {
      if (!(error instanceof ComposioError)) throw error;
      log.warn('composio.toolkit_left_out', { toolkit: slug, status: error.status });
      return undefined;
    }
  }

  /** The project's enabled auth configs, for one toolkit or all: the user's own, and Composio's. */
  async authConfigs(toolkit?: string): Promise<{ custom: OwnAuthConfig[]; managed: string[] }> {
    const items: z.infer<typeof AuthConfigItem>[] = [];
    let cursor: string | null | undefined;
    do {
      const page = await this.#request(AuthConfigPage, 'GET', '/auth_configs', {
        limit: String(AUTH_CONFIG_PAGE),
        ...(toolkit ? { toolkit_slug: toolkit } : {}),
        ...(cursor ? { cursor } : {}),
      });
      items.push(...page.items);
      cursor = page.items.length > 0 ? page.next_cursor : undefined;
    } while (cursor);
    const enabled = items.filter((item) => item.status === 'ENABLED');
    return {
      custom: enabled
        .filter((item) => !item.is_composio_managed)
        .map(({ id, name, toolkit: { slug } }) => ({ id, name, toolkit: slug })),
      managed: enabled.filter((item) => item.is_composio_managed).map(({ id }) => id),
    };
  }

  /** Create an auth config that signs in to a toolkit with Composio's own OAuth app. */
  async createAuthConfig(toolkit: string): Promise<string> {
    const created = await this.#request(CreatedAuthConfig, 'POST', '/auth_configs', undefined, {
      toolkit: { slug: toolkit },
      auth_config: { type: 'use_composio_managed_auth' },
    });
    return created.auth_config.id;
  }

  /** Start a sign-in: the user opens `redirectUrl`; the account turns ACTIVE once they finish. */
  async link(
    authConfigId: string,
    userId: string,
  ): Promise<{ redirectUrl: string; accountId: string }> {
    const link = await this.#request(Link, 'POST', '/connected_accounts/link', undefined, {
      auth_config_id: authConfigId,
      user_id: userId,
    });
    return { redirectUrl: link.redirect_url, accountId: link.connected_account_id };
  }

  /** INITIALIZING, INITIATED, ACTIVE, FAILED, EXPIRED, INACTIVE or REVOKED. */
  async accountStatus(accountId: string): Promise<string> {
    const path = `/connected_accounts/${encodeURIComponent(accountId)}`;
    return (await this.#request(Account, 'GET', path)).status;
  }

  async deleteAccount(accountId: string): Promise<void> {
    const path = `/connected_accounts/${encodeURIComponent(accountId)}`;
    await this.#request(z.unknown(), 'DELETE', path);
  }

  /** The toolkit's important tools at their latest version; the first page if none are marked. */
  async tools(toolkit: string): Promise<ComposioTool[]> {
    const list = (important: boolean) =>
      this.#request(Page(ToolItem), 'GET', '/tools', {
        toolkit_slug: toolkit,
        toolkit_versions: 'latest',
        include_deprecated: 'false',
        limit: String(TOOLS_PER_TOOLKIT),
        ...(important ? { important: 'true' } : {}),
      });
    const important = await list(true);
    const items = important.items.length > 0 ? important.items : (await list(false)).items;
    return items.slice(0, TOOLS_PER_TOOLKIT);
  }

  /** Run a tool for the user's connected account, at the version its schema was read from. */
  async execute(
    slug: string,
    call: { userId: string; accountId: string; version: string | null; input: unknown },
    signal: AbortSignal,
  ): Promise<unknown> {
    const result = await this.#request(
      Execution,
      'POST',
      `/tools/execute/${encodeURIComponent(slug)}`,
      undefined,
      {
        arguments: call.input,
        user_id: call.userId,
        connected_account_id: call.accountId,
        ...(call.version ? { version: call.version } : {}),
      },
      signal,
    );
    if (!result.successful) throw new Error(result.error ?? `${slug} failed`);
    return result.data;
  }

  async #request<T extends z.ZodType>(
    schema: T,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    params?: Record<string, string>,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<z.infer<T>> {
    const url = new URL(`${this.options.baseUrl.replace(/\/$/, '')}${path}`);
    for (const [name, value] of Object.entries(params ?? {})) url.searchParams.set(name, value);
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const response = await this.#fetch(url, {
      method,
      headers: {
        'x-api-key': this.options.apiKey,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = await response.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch (error) {
      throw new ComposioError(`Composio sent an unreadable reply (${response.status})`, 502, {
        cause: error,
      });
    }
    if (!response.ok) {
      const parsed = ErrorBody.safeParse(json);
      const message = parsed.success ? parsed.data.error.message : response.statusText;
      throw new ComposioError(`Composio: ${message}`, response.status);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new ComposioError(`Composio sent an unexpected reply to ${method} ${path}`, 502);
    }
    return parsed.data;
  }
}

/** The page refuses a whole list with one slug in it that tippi can't connect. */
const isConnectable = (slug: string) => ToolkitSlug.safeParse(slug).success;

/** Whether a search finds a toolkit, looking where Composio's own does. */
function matches({ slug, name, meta }: z.infer<typeof ToolkitItem>, search = ''): boolean {
  return `${slug} ${name} ${meta?.description ?? ''}`.toLowerCase().includes(search.toLowerCase());
}

/** The tippi Registry's ID for a category: it names them as Composio does. */
function categoryId(name: string): string {
  const words = name
    .replaceAll('&', ' and ')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return words.filter(Boolean).join('-');
}
