import type {
  AddMcpServer,
  ComposioSetup,
  Connector,
  ConnectorStatus,
  ConnectStarted,
  Toolkit,
} from '@tippi/protocol';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { ConnectorRow } from '../db/schema.js';
import { transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import { log } from '../log.js';
import type { ProjectStore } from '../projects/project-store.js';
import type { Vault } from '../secrets/vault.js';
import type { EngineTool } from '../tools/tool.js';
import { ComposioClient, ComposioError } from './composio.js';
import {
  composioPermissions,
  connectorTools,
  mcpPermissions,
  StoredPermissions,
} from './connector-tools.js';
import { McpClients, type McpTarget } from './mcp-clients.js';
import { ComposioConfig, connectorFromRow, McpConfig } from './rows.js';

/** How long a sign-in in progress is left to finish before a new one may take its place. */
const SIGN_IN_WINDOW_MS = 10 * 60_000;

const COMPOSIO_SETTING = 'composio';
/** The key's vault entry, and this install's Composio user, kept when the key is replaced. */
const ComposioSetting = z.object({ secretId: z.string(), userId: z.string() });
const SecretValues = z.record(z.string(), z.string());
const ENDED = new Set(['FAILED', 'EXPIRED', 'INACTIVE', 'REVOKED']);

export class ConnectorError extends Error {
  constructor(
    message: string,
    readonly code: 'not-found' | 'conflict' | 'invalid',
  ) {
    super(message);
    this.name = 'ConnectorError';
  }
}

export interface ConnectorDeps {
  db: Db;
  vault: Pick<Vault, 'put' | 'get' | 'delete'>;
  clock: Clock;
  projects: Pick<ProjectStore, 'enableConnector'>;
  /** Composio's API, or later the relay standing in for it (CON-1, CON-2). */
  composioUrl: string;
  /** Tests pass a fake Composio. */
  fetch?: typeof fetch;
}

/** What an agent calls an account: its label, or its place among the app's accounts. */
/**
 * What an agent calls each of an app's accounts in a project: its label, else "account N". A
 * label can match another's name, as "Account 2" an unlabelled second account's: a later one
 * gets a number, so a call always reaches the account the agent named.
 */
export function accountNames(labels: readonly string[]): string[] {
  const names: string[] = [];
  const taken = (name: string) => names.some((each) => each.toLowerCase() === name.toLowerCase());
  for (const [index, label] of labels.entries()) {
    const base = label || `account ${index + 1}`;
    let name = base;
    for (let n = 2; taken(name); n += 1) name = `${base} (${n})`;
    names.push(name);
  }
  return names;
}

/**
 * Connectors (J8): Composio toolkits signed in through Composio, and MCP servers added by URL
 * or command. Each declares its tools (CON-4); agents get the tools of the connectors in their
 * `access.connectors`, and only those, through the accounts switched on in their project. An
 * app can be connected more than once, as accounts told apart by a label (TP-280).
 */
export class Connectors {
  readonly #mcp = new McpClients();

  constructor(private readonly deps: ConnectorDeps) {}

  async composioSetup(tenantId: string): Promise<ComposioSetup> {
    return { hasKey: (await this.#composioSetting(tenantId)) !== undefined };
  }

  /** Check the user's own Composio key works, then keep it in the vault (CON-2). */
  async setComposioKey(tenantId: string, apiKey: string): Promise<void> {
    await this.#client(apiKey).check();
    const existing = await this.#composioSetting(tenantId);
    const now = this.deps.clock.now();
    await transaction(this.deps.db, async (tx) => {
      const value = JSON.stringify({
        secretId: await this.deps.vault.put(tx, tenantId, apiKey),
        userId: existing?.userId ?? `tippi-${newId()}`,
      });
      await tx.db
        .insertInto('settings')
        .values({ tenant_id: tenantId, key: COMPOSIO_SETTING, value, updated_at: now })
        .onConflict((conflict) =>
          conflict.columns(['tenant_id', 'key']).doUpdateSet({ value, updated_at: now }),
        )
        .execute();
      // After the new one is saved: with no secret left, the vault would make a new master key,
      // and this one would not open if the transaction rolled back.
      if (existing) await this.deps.vault.delete(tx, tenantId, existing.secretId);
    });
  }

  async toolkits(tenantId: string, search: string | undefined): Promise<Toolkit[]> {
    return (await this.#composio(tenantId)).client.toolkits(search);
  }

  /**
   * Start signing in to a toolkit, as a new account of it. The connector is pending until
   * `refresh` sees it active. It is switched on in `projectId`, and wherever the app had none.
   */
  async connect(tenantId: string, toolkit: string, projectId?: string): Promise<ConnectStarted> {
    const { client, userId } = await this.#composio(tenantId);
    const accounts = await this.#rows(tenantId)
      .where('key', '=', toolkit)
      .orderBy('created_at')
      .execute();
    const now = this.deps.clock.now();
    // A sign-in that failed or was left is tried again in place, so tries don't pile up. One
    // still in progress, perhaps in another window, keeps its row and gets to finish.
    const retry = accounts.find(
      (row) =>
        row.status !== 'active' &&
        (row.status !== 'pending' || now - row.updated_at > SIGN_IN_WINDOW_MS),
    );
    const name = await client.toolkitName(toolkit);
    const link = await client.link(await client.authConfig(toolkit), userId);
    const row: ConnectorRow = {
      id: retry?.id ?? newId(),
      tenant_id: tenantId,
      kind: 'composio',
      key: toolkit,
      name,
      label: retry?.label ?? freeLabel(accounts.map((account) => account.label)),
      status: 'pending',
      config: JSON.stringify({ toolkit, accountId: link.accountId }),
      secret_id: null,
      permissions: JSON.stringify({ tools: [], scopes: [] }),
      created_at: retry?.created_at ?? now,
      updated_at: now,
    };
    await transaction(this.deps.db, async (tx) => {
      if (retry) {
        await tx.db
          .updateTable('connectors')
          .set({ status: row.status, config: row.config, name, updated_at: now })
          .where('id', '=', retry.id)
          .execute();
      } else {
        await tx.db.insertInto('connectors').values(row).execute();
      }
      await this.deps.projects.enableConnector(tx, tenantId, row, projectId);
    });
    // The sign-in it replaces never finished: its half-made account goes on Composio's side too.
    if (retry) {
      const { accountId } = parseJson(ComposioConfig, retry.config, 'connectors.config');
      await client.deleteAccount(accountId).catch((error: unknown) => {
        if (error instanceof ComposioError && error.status === 404) return;
        log.warn('connectors.stale_account_left', { connectorId: retry.id, error: String(error) });
      });
    }
    return { connector: connectorFromRow(row), redirectUrl: link.redirectUrl };
  }

  /** Name an account, e.g. "work", so the user and agents can tell an app's accounts apart. */
  async setLabel(tenantId: string, id: string, label: string): Promise<Connector> {
    const row = await this.#rows(tenantId).where('id', '=', id).executeTakeFirst();
    if (!row) throw new ConnectorError('Connector not found', 'not-found');
    const siblings = await this.#rows(tenantId)
      .where('key', '=', row.key)
      .where('id', '!=', id)
      .execute();
    if (label && siblings.some((other) => other.label.toLowerCase() === label.toLowerCase())) {
      throw new ConnectorError(`Another ${row.name} account is called ${label}`, 'conflict');
    }
    await this.deps.db.kysely
      .updateTable('connectors')
      .set({ label, updated_at: this.deps.clock.now() })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
    return connectorFromRow({ ...row, label });
  }

  /** Check sign-ins in progress. A finished one declares its tools (CON-4). */
  async refresh(tenantId: string): Promise<Connector[]> {
    const pending = await this.#rows(tenantId)
      .where('kind', '=', 'composio')
      .where('status', '=', 'pending')
      .execute();
    if (pending.length > 0) {
      const { client } = await this.#composio(tenantId);
      for (const row of pending) {
        const { toolkit, accountId } = parseJson(ComposioConfig, row.config, 'connectors.config');
        const status = await client.accountStatus(accountId);
        if (status === 'ACTIVE') {
          const permissions = composioPermissions(toolkit, await client.tools(toolkit));
          await this.#update(tenantId, row.id, 'active', JSON.stringify(permissions));
        } else if (ENDED.has(status)) {
          await this.#update(tenantId, row.id, 'failed');
        }
      }
    }
    return this.list(tenantId);
  }

  /**
   * Add an MCP server and read its tools. Header and environment values go in the vault. It is
   * switched on in every project, as no project has it yet.
   */
  async addMcpServer(tenantId: string, input: AddMcpServer): Promise<Connector> {
    const values = (input.transport === 'http' ? input.headers : input.env) ?? {};
    const target: McpTarget =
      input.transport === 'http'
        ? { transport: 'http', url: input.url, headers: values }
        : { transport: 'stdio', command: input.command, args: input.args ?? [], env: values };
    const permissions = mcpPermissions(input.name, await this.#mcp.tools(target));
    const id = newId();
    const now = this.deps.clock.now();
    return transaction(this.deps.db, async (tx) => {
      const secretId =
        Object.keys(values).length > 0
          ? await this.deps.vault.put(tx, tenantId, JSON.stringify(values))
          : null;
      const row: ConnectorRow = {
        id,
        tenant_id: tenantId,
        kind: 'mcp',
        key: `mcp:${id}`,
        name: input.name,
        label: '',
        status: 'active',
        config: JSON.stringify(
          target.transport === 'http'
            ? { transport: 'http', url: target.url }
            : { transport: 'stdio', command: target.command, args: target.args },
        ),
        secret_id: secretId,
        permissions: JSON.stringify(permissions),
        created_at: now,
        updated_at: now,
      };
      await tx.db.insertInto('connectors').values(row).execute();
      await this.deps.projects.enableConnector(tx, tenantId, row, undefined);
      return connectorFromRow(row);
    });
  }

  async list(tenantId: string): Promise<Connector[]> {
    const rows = await this.#rows(tenantId).orderBy('created_at').execute();
    return rows.map(connectorFromRow);
  }

  /** Disconnect: the Composio account is deleted there too; an MCP server is closed. */
  async remove(tenantId: string, id: string): Promise<void> {
    const row = await this.#rows(tenantId).where('id', '=', id).executeTakeFirst();
    if (!row) throw new ConnectorError('Connector not found', 'not-found');
    if (row.kind === 'composio' && (await this.#composioSetting(tenantId))) {
      const { client } = await this.#composio(tenantId);
      const { accountId } = parseJson(ComposioConfig, row.config, 'connectors.config');
      await client.deleteAccount(accountId).catch((error: unknown) => {
        // Already gone on Composio's side is what we wanted.
        if (!(error instanceof ComposioError && error.status === 404)) throw error;
      });
    }
    if (row.kind === 'mcp') await this.#mcp.close(row.id);
    await transaction(this.deps.db, async (tx) => {
      await tx.db
        .deleteFrom('connectors')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .execute();
      await tx.db.deleteFrom('project_connectors').where('connector_id', '=', id).execute();
      if (row.secret_id) await this.deps.vault.delete(tx, tenantId, row.secret_id);
    });
  }

  /**
   * The tools of these apps, as declared when they were added, through the accounts switched on
   * in the project. Several accounts of one app share one set of tools that names the account.
   */
  async toolsFor(
    tenantId: string,
    projectId: string,
    keys: readonly string[],
  ): Promise<EngineTool[]> {
    if (keys.length === 0) return [];
    const rows = await this.#rows(tenantId)
      .where('key', 'in', keys)
      .where('status', '=', 'active')
      .where('id', 'in', (eb) =>
        eb
          .selectFrom('project_connectors')
          .select('connector_id')
          .where('project_id', '=', projectId),
      )
      .orderBy('created_at')
      .execute();
    const byApp = new Map<string, ConnectorRow[]>();
    for (const row of rows) byApp.set(row.key, [...(byApp.get(row.key) ?? []), row]);
    return [...byApp.values()].flatMap((accounts) => this.#toolsOf(tenantId, accounts));
  }

  close(): Promise<void> {
    return this.#mcp.closeAll();
  }

  #toolsOf(tenantId: string, accounts: readonly ConnectorRow[]): EngineTool[] {
    const [row] = accounts;
    if (!row) return [];
    const permissions = parseJson(StoredPermissions, row.permissions, 'connectors.permissions');
    if (row.kind === 'composio') {
      const names = accountNames(accounts.map((account) => account.label));
      return connectorTools(
        { group: `connector:${row.key}`, name: row.name, accounts: names },
        permissions,
        async (tool, input, signal, account) => {
          const chosen = accounts[account === undefined ? 0 : names.indexOf(account)] ?? row;
          const { accountId } = parseJson(ComposioConfig, chosen.config, 'connectors.config');
          const { client, userId } = await this.#composio(tenantId);
          const call = { userId, accountId, version: tool.version, input };
          return client.execute(tool.remote, call, signal);
        },
      );
    }
    return connectorTools({ group: row.key, name: row.name }, permissions, (tool, input, signal) =>
      this.#mcp.call(row.id, () => this.#mcpTarget(tenantId, row), tool.remote, input, signal),
    );
  }

  async #mcpTarget(tenantId: string, row: ConnectorRow): Promise<McpTarget> {
    const config = parseJson(McpConfig, row.config, 'connectors.config');
    const values = row.secret_id
      ? parseJson(SecretValues, await this.deps.vault.get(tenantId, row.secret_id), 'secrets')
      : {};
    return config.transport === 'http'
      ? { ...config, headers: values }
      : { ...config, env: values };
  }

  #rows(tenantId: string) {
    return this.deps.db.kysely
      .selectFrom('connectors')
      .selectAll()
      .where('tenant_id', '=', tenantId);
  }

  async #update(tenantId: string, id: string, status: ConnectorStatus, permissions?: string) {
    await this.deps.db.kysely
      .updateTable('connectors')
      .set({ status, permissions, updated_at: this.deps.clock.now() })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .execute();
  }

  async #composioSetting(tenantId: string) {
    const row = await this.deps.db.kysely
      .selectFrom('settings')
      .select('value')
      .where('tenant_id', '=', tenantId)
      .where('key', '=', COMPOSIO_SETTING)
      .executeTakeFirst();
    return row && parseJson(ComposioSetting, row.value, 'settings.composio');
  }

  async #composio(tenantId: string): Promise<{ client: ComposioClient; userId: string }> {
    const setting = await this.#composioSetting(tenantId);
    if (!setting) throw new ConnectorError('Add your Composio API key first', 'invalid');
    const apiKey = await this.deps.vault.get(tenantId, setting.secretId);
    return { client: this.#client(apiKey), userId: setting.userId };
  }

  #client(apiKey: string): ComposioClient {
    return new ComposioClient({ baseUrl: this.deps.composioUrl, apiKey, fetch: this.deps.fetch });
  }
}

/**
 * A new account's label: none for an app's first, then the first "Account N" not in use, so
 * agents can always tell accounts apart.
 */
export function freeLabel(taken: readonly string[]): string {
  if (taken.length === 0) return '';
  const used = new Set(taken.map((label) => label.toLowerCase()));
  let n = 2;
  while (used.has(`account ${n}`)) n += 1;
  return `Account ${n}`;
}
