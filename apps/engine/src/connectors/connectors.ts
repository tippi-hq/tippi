import type {
  AddMcpServer,
  AuthConfig,
  ComposioSetup,
  Connector,
  ConnectorStatus,
  ConnectRegistry,
  ConnectStarted,
  ConnectToolkit,
  RegistryList,
  ReplaceKey,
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
import { ConnectorError } from './connector-error.js';
import {
  composioPermissions,
  connectorTools,
  StoredPermissions,
  type StoredTool,
} from './connector-tools.js';
import { McpServers, secretsOf } from './mcp-servers.js';
import type { SignInAnswer } from './mcp-sign-in.js';
import type { Registry } from './registry.js';
import { ComposioConfig, connectorFromRow, freeLabel, rowToRetry } from './rows.js';

const COMPOSIO_SETTING = 'composio';
/** The key's vault entry, and this install's Composio user, kept when the key is replaced. */
const ComposioSetting = z.object({ secretId: z.string(), userId: z.string() });
const ENDED = new Set(['FAILED', 'EXPIRED', 'INACTIVE', 'REVOKED']);

export interface ConnectorDeps {
  db: Db;
  vault: Pick<Vault, 'put' | 'get' | 'replace' | 'delete'>;
  clock: Clock;
  projects: Pick<ProjectStore, 'enableConnector'>;
  registry: Pick<Registry, 'list' | 'entry'>;
  /** Where an MCP server's sign-in sends the browser back to. */
  signInReturnUrl: () => string;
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
 * Which of the user's own auth configs to sign in with: their only one, or the one they chose.
 * They set it up on purpose, so it comes before a Composio-managed one.
 */
function chosenAuthConfig(
  custom: readonly AuthConfig[],
  app: string,
  chosen: string | undefined,
): string | undefined {
  if (chosen !== undefined) {
    if (custom.some(({ id }) => id === chosen)) return chosen;
    throw new ConnectorError(
      `That auth config for ${app} is no longer enabled in Composio. Close this and connect ${app} again.`,
      'invalid',
    );
  }
  if (custom.length > 1) {
    throw new ConnectorError(
      `You have several auth configs for ${app} in Composio. Close this and connect ${app} again to choose one.`,
      'invalid',
    );
  }
  return custom[0]?.id;
}

/**
 * Connectors (J8): Composio toolkits signed in through Composio, and MCP servers, ready-made or
 * the user's own. Each declares its tools (CON-4); agents get the tools of the connectors in their
 * `access.connectors`, and only those, through the accounts switched on in their project. An
 * app can be connected more than once, as accounts told apart by a label (TP-280).
 */
export class Connectors {
  readonly #mcp: McpServers;

  constructor(private readonly deps: ConnectorDeps) {
    this.#mcp = new McpServers(deps);
  }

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

  /** The user's own auth configs to choose from before connecting; none if there is no choice. */
  async authConfigChoices(tenantId: string, toolkit: string): Promise<AuthConfig[]> {
    const { client } = await this.#composio(tenantId);
    const { custom } = await client.authConfigs(toolkit);
    return custom.length > 1 ? custom.map(({ id, name }) => ({ id, name })) : [];
  }

  /**
   * Start signing in to a toolkit, as a new account of it. The connector is pending until
   * `refresh` sees it active. It is switched on in `projectId`, and wherever the app had none.
   */
  async connect(
    tenantId: string,
    toolkit: string,
    { projectId, authConfigId }: Omit<ConnectToolkit, 'toolkit'> = {},
  ): Promise<ConnectStarted> {
    const { client, userId } = await this.#composio(tenantId);
    const accounts = await this.#rows(tenantId)
      .where('key', '=', toolkit)
      .orderBy('created_at')
      .execute();
    const now = this.deps.clock.now();
    const retry = rowToRetry(accounts, now);
    const name = await client.toolkitName(toolkit);
    const { custom, managed } = await client.authConfigs(toolkit);
    const authConfig =
      chosenAuthConfig(custom, name, authConfigId) ??
      managed[0] ??
      (await client.createAuthConfig(toolkit));
    const link = await client.link(authConfig, userId);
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
    await this.#mcp.dropLeftSignIns(tenantId);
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
   * Add an MCP server and read its tools. It is switched on in every project, as no project has
   * it yet. One that wants a sign-in is pending until the user finishes it.
   */
  addMcpServer(tenantId: string, input: AddMcpServer): Promise<Connector> {
    return this.#mcp.add(tenantId, input);
  }

  /** Ready-made MCP servers (CON-6). */
  registry(): Promise<RegistryList> {
    return this.deps.registry.list();
  }

  connectRegistry(tenantId: string, input: ConnectRegistry): Promise<Connector> {
    return this.#mcp.connectRegistry(tenantId, input);
  }

  /** Sign in to an MCP server again, keeping the account. */
  signIn(tenantId: string, id: string): Promise<Connector> {
    return this.#mcp.signInAgain(tenantId, id);
  }

  /** Use another key with an MCP server, keeping the account. */
  replaceKey(tenantId: string, id: string, input: ReplaceKey): Promise<Connector> {
    return this.#mcp.replaceKey(tenantId, id, input);
  }

  finishSignIn(state: string, answer: SignInAnswer): Promise<boolean> {
    return this.#mcp.finishSignIn(state, answer);
  }

  async list(tenantId: string): Promise<Connector[]> {
    const rows = await this.#rows(tenantId).orderBy('created_at').execute();
    return rows.map((row) => ({
      ...connectorFromRow(row),
      signInUrl: this.#mcp.signInUrl(row.id),
    }));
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
    // As it was when deleted: it may have got a sign-in or another key since it was read.
    const deleted = await transaction(this.deps.db, async (tx) => {
      const deleted = await tx.db
        .deleteFrom('connectors')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirst();
      await tx.db.deleteFrom('project_connectors').where('connector_id', '=', id).execute();
      const secrets = deleted?.kind === 'mcp' ? secretsOf(deleted) : [];
      for (const secret of secrets) await this.deps.vault.delete(tx, tenantId, secret);
      return deleted;
    });
    // Last, so that no call can connect to it again.
    if (deleted?.kind === 'mcp') await this.#mcp.disconnect(deleted);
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
    return this.#mcp.close();
  }

  #toolsOf(tenantId: string, accounts: readonly ConnectorRow[]): EngineTool[] {
    const [row] = accounts;
    if (!row) return [];
    const names = accountNames(accounts.map((account) => account.label));
    const declared = accounts.map(
      (account) =>
        parseJson(StoredPermissions, account.permissions, 'connectors.permissions').tools,
    );
    // A server may offer one account more than another: together they have every tool. Where they
    // disagree, one that says the tool makes changes counts, so that it can't go unasked.
    const tools = new Map<string, StoredTool>();
    for (const tool of declared.flat()) {
      const known = tools.get(tool.name);
      if (!known || (tool.changes && !known.changes)) tools.set(tool.name, tool);
    }
    const group = row.kind === 'mcp' ? row.key : `connector:${row.key}`;
    return connectorTools(
      { group, name: row.name, accounts: names },
      { tools: [...tools.values()], scopes: [] },
      async ({ name }, input, signal, account) => {
        const index = account === undefined ? 0 : names.indexOf(account);
        const chosen = accounts[index] ?? row;
        const tool = declared[index]?.find((each) => each.name === name);
        if (!tool) throw new Error(`${row.name}’s ${names[index]} can’t do this`);
        if (chosen.kind === 'mcp') return this.#mcp.call(chosen, tool.remote, input, signal);
        const { accountId } = parseJson(ComposioConfig, chosen.config, 'connectors.config');
        const { client, userId } = await this.#composio(tenantId);
        const call = { userId, accountId, version: tool.version, input };
        return client.execute(tool.remote, call, signal);
      },
    );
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
