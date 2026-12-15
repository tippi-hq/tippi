import type {
  AddMcpServer,
  ComposioSetup,
  Connector,
  ConnectorStatus,
  ConnectStarted,
  Toolkit,
} from '@dotkin/protocol';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { ConnectorRow } from '../db/schema.js';
import { transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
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
  /** Composio's API, or later the relay standing in for it (CON-1, CON-2). */
  composioUrl: string;
  /** Tests pass a fake Composio. */
  fetch?: typeof fetch;
}

/**
 * Connectors (J8): Composio toolkits signed in through Composio, and MCP servers added by URL
 * or command. Each declares its tools (CON-4); agents get the tools of the connectors in their
 * `access.connectors`, and only those.
 */
export class Connectors {
  readonly #mcp = new McpClients();
  /** Runs after a Composio account finishes connecting, e.g. to start discovery reports. */
  onActive: ((tenantId: string, key: string) => Promise<void>) | undefined;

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
      if (existing) await this.deps.vault.delete(tx, tenantId, existing.secretId);
      const value = JSON.stringify({
        secretId: await this.deps.vault.put(tx, tenantId, apiKey),
        userId: existing?.userId ?? `dotkin-${newId()}`,
      });
      await tx.db
        .insertInto('settings')
        .values({ tenant_id: tenantId, key: COMPOSIO_SETTING, value, updated_at: now })
        .onConflict((conflict) =>
          conflict.columns(['tenant_id', 'key']).doUpdateSet({ value, updated_at: now }),
        )
        .execute();
    });
  }

  async toolkits(tenantId: string, search: string | undefined): Promise<Toolkit[]> {
    return (await this.#composio(tenantId)).client.toolkits(search);
  }

  /** Start signing in to a toolkit. The connector is pending until `refresh` sees it active. */
  async connect(tenantId: string, toolkit: string): Promise<ConnectStarted> {
    const { client, userId } = await this.#composio(tenantId);
    const existing = await this.#rows(tenantId).where('key', '=', toolkit).executeTakeFirst();
    if (existing?.status === 'active') {
      throw new ConnectorError(`${existing.name} is already connected`, 'conflict');
    }
    const name = await client.toolkitName(toolkit);
    const link = await client.link(await client.authConfig(toolkit), userId);
    const now = this.deps.clock.now();
    const row: ConnectorRow = {
      id: existing?.id ?? newId(),
      tenant_id: tenantId,
      kind: 'composio',
      key: toolkit,
      name,
      status: 'pending',
      config: JSON.stringify({ toolkit, accountId: link.accountId }),
      secret_id: null,
      permissions: JSON.stringify({ tools: [], scopes: [] }),
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    await this.deps.db.kysely
      .insertInto('connectors')
      .values(row)
      .onConflict((conflict) =>
        conflict
          .columns(['tenant_id', 'key'])
          .doUpdateSet({ status: row.status, config: row.config, name, updated_at: now }),
      )
      .execute();
    return { connector: connectorFromRow(row), redirectUrl: link.redirectUrl };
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
          await this.onActive?.(tenantId, row.key);
        } else if (ENDED.has(status)) {
          await this.#update(tenantId, row.id, 'failed');
        }
      }
    }
    return this.list(tenantId);
  }

  /** Add an MCP server and read its tools. Header and environment values go in the vault. */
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
      if (row.secret_id) await this.deps.vault.delete(tx, tenantId, row.secret_id);
    });
  }

  /** The tools of these connectors, as declared when they were added. */
  async toolsFor(tenantId: string, keys: readonly string[]): Promise<EngineTool[]> {
    if (keys.length === 0) return [];
    const rows = await this.#rows(tenantId)
      .where('key', 'in', keys)
      .where('status', '=', 'active')
      .orderBy('created_at')
      .execute();
    return rows.flatMap((row) => this.#toolsOf(tenantId, row));
  }

  close(): Promise<void> {
    return this.#mcp.closeAll();
  }

  #toolsOf(tenantId: string, row: ConnectorRow): EngineTool[] {
    const permissions = parseJson(StoredPermissions, row.permissions, 'connectors.permissions');
    if (row.kind === 'composio') {
      const { accountId } = parseJson(ComposioConfig, row.config, 'connectors.config');
      return connectorTools(
        { group: `connector:${row.key}`, name: row.name },
        permissions,
        async (tool, input, signal) => {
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
