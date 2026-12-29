import type { Toolkit } from '@tippi/protocol';
import { z } from 'zod';

/** Composio's public API. The relay (RLY-3) will stand in for it through TIPPI_COMPOSIO_URL. */
export const COMPOSIO_URL = 'https://backend.composio.dev/api/v3';

const TIMEOUT_MS = 30_000;
const TOOLKIT_PAGE = 40;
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
const AuthConfigItem = z.object({ id: z.string(), status: z.string() });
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

  /** Toolkits a user can sign in to with Composio's own OAuth apps, most used first. */
  async toolkits(search: string | undefined): Promise<Toolkit[]> {
    const page = await this.#request(Page(ToolkitItem), 'GET', '/toolkits', {
      limit: String(TOOLKIT_PAGE),
      sort_by: 'usage',
      ...(search ? { search } : {}),
    });
    return page.items
      .filter((item) => (item.composio_managed_auth_schemes ?? []).length > 0)
      .map((item) => ({
        slug: item.slug,
        name: item.name,
        description: item.meta?.description ?? '',
        categories: item.meta?.categories?.map((category) => categoryId(category.name)),
      }));
  }

  async toolkitName(slug: string): Promise<string> {
    return (await this.#request(ToolkitItem, 'GET', `/toolkits/${encodeURIComponent(slug)}`)).name;
  }

  /** The project's Composio-managed auth config for a toolkit, created on first use. */
  async authConfig(toolkit: string): Promise<string> {
    const existing = await this.#request(Page(AuthConfigItem), 'GET', '/auth_configs', {
      toolkit_slug: toolkit,
      is_composio_managed: 'true',
    });
    const enabled = existing.items.find((item) => item.status === 'ENABLED');
    if (enabled) return enabled.id;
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

/** The tippi Registry's ID for a category: it names them as Composio does. */
function categoryId(name: string): string {
  const words = name
    .replaceAll('&', ' and ')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return words.filter(Boolean).join('-');
}
