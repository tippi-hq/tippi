import type { AddMcpServer, Connector, ConnectRegistry, ReplaceKey } from '@tippi/protocol';
import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import type { ConnectorRow } from '../db/schema.js';
import { type Tx, transaction } from '../db/transaction.js';
import { newId } from '../ids.js';
import { log } from '../log.js';
import type { ProjectStore } from '../projects/project-store.js';
import type { Vault } from '../secrets/vault.js';
import { ConnectorError } from './connector-error.js';
import { mcpPermissions, type StoredPermissions } from './connector-tools.js';
import {
  type AccessToken,
  McpClients,
  type McpTarget,
  McpUnreachableError,
  type SignInChallenge,
  SignInNeededError,
} from './mcp-clients.js';
import type { SignInAnswer, StartedSignIn } from './mcp-sign-in.js';
import { type Registry, requestFor } from './registry.js';
import { connectorFromRow, freeLabel, McpConfig, rowToRetry, SIGN_IN_WINDOW_MS } from './rows.js';

/** Where a sign-in sends the browser back to. */
export const SIGN_IN_PATH = '/connectors/sign-in';
const SecretValues = z.record(z.string(), z.string());
const NO_PERMISSIONS: StoredPermissions = { tools: [], scopes: [] };

export interface McpServerDeps {
  db: Db;
  vault: Pick<Vault, 'put' | 'get' | 'replace' | 'delete'>;
  clock: Clock;
  projects: Pick<ProjectStore, 'enableConnector'>;
  registry: Pick<Registry, 'entry'>;
  /** Where a sign-in sends the browser back to: this engine, on this computer. */
  signInReturnUrl: () => string;
}

/** A sign-in the user has open in the browser. Lost with the engine: the user starts again. */
interface OpenSignIn extends StartedSignIn {
  tenantId: string;
  connectorId: string;
  startedAt: number;
  /** The browser came back once; it can't do so again. */
  isAnswered: boolean;
}

type HttpConfig = Extract<McpConfig, { transport: 'http' }>;

/** MCP servers as connectors: ones the user adds (CON-3) and ones from the tippi Registry (CON-6). */
export class McpServers {
  readonly #clients = new McpClients();
  readonly #signIns = new Map<string, OpenSignIn>();
  /** What each server asked for when it last refused a call: it may not say so again. */
  readonly #refusals = new Map<string, SignInChallenge>();
  /** By the token refused, one renewal at a time: a refresh token often works only once. */
  readonly #renewals = new Map<string, Promise<string | undefined>>();

  constructor(private readonly deps: McpServerDeps) {}

  /** Add a server by URL or command. Header and environment values go in the vault. */
  add(tenantId: string, input: AddMcpServer): Promise<Connector> {
    const id = newId();
    const { name } = input;
    const [config, values]: [McpConfig, Record<string, string> | undefined] =
      input.transport === 'http'
        ? [{ transport: 'http', url: input.url }, input.headers]
        : [{ transport: 'stdio', command: input.command, args: input.args ?? [] }, input.env];
    const row = this.#newRow(tenantId, { id, key: `mcp:${id}`, name, label: '', config });
    return this.#connect(row, config, values ?? {}, true);
  }

  /** Connect a server from the registry, as a new account of it. */
  async connectRegistry(tenantId: string, input: ConnectRegistry): Promise<Connector> {
    const entry = await this.deps.registry.entry(input.registryId);
    if (!entry) throw new ConnectorError('That connector is no longer available', 'not-found');
    const { url, headers } = requestFor(entry, input.inputs ?? {});
    const key = `mcp:${entry.id}`;
    const accounts = await this.#rows(tenantId)
      .where('key', '=', key)
      .orderBy('created_at')
      .execute();
    const config: McpConfig = { transport: 'http', url, logo: entry.logo };
    // With another choice, such as another data centre, an account that was signed in is not this one.
    const isElsewhere = (row: ConnectorRow) => entry.urlTemplate && httpConfig(row).url !== url;
    const now = this.deps.clock.now();
    // One whose key was refused waits for `replaceKey`: this key may be another account's.
    const here = accounts.filter((row) => !row.secret_id && !isElsewhere(row));
    const neverSignedIn = accounts.filter((row) => !hasAccount(row));
    const retry = rowToRetry(here, now) ?? rowToRetry(neverSignedIn, now);
    if (retry) return this.#connect(retry, config, headers, false);
    const label = freeLabel(accounts.map((account) => account.label));
    const row = this.#newRow(tenantId, { id: newId(), key, name: entry.name, label, config });
    return this.#connect(row, config, headers, true);
  }

  /** Sign in again to a server that stopped accepting the last sign-in, keeping the account. */
  async signInAgain(tenantId: string, id: string): Promise<Connector> {
    const row = await this.#rows(tenantId).where('id', '=', id).executeTakeFirst();
    const config = row?.kind === 'mcp' ? configOf(row) : undefined;
    if (!row || !config) throw new ConnectorError('Connector not found', 'not-found');
    if (config.transport !== 'http' || row.secret_id) {
      throw new ConnectorError(`${row.name} has no sign-in`, 'invalid');
    }
    return this.#connect(row, config, {}, false);
  }

  /** Use another key with a server, keeping the account. One the server refuses changes nothing. */
  async replaceKey(tenantId: string, id: string, input: ReplaceKey): Promise<Connector> {
    const row = await this.#row(tenantId, id);
    const config = row.kind === 'mcp' ? configOf(row) : undefined;
    if (config?.transport !== 'http' || !row.secret_id) {
      throw new ConnectorError(`${row.name} has no key to replace`, 'invalid');
    }
    const isOwn = row.key === `mcp:${row.id}`;
    if ('headers' in input !== isOwn) {
      throw new ConnectorError(`${row.name} takes another kind of key`, 'invalid');
    }
    const { url, headers } =
      'headers' in input
        ? { url: config.url, headers: input.headers }
        : await this.#registryRequest(row, input.inputs);
    if (Object.keys(headers).length === 0) {
      throw new ConnectorError(`${row.name} needs a key`, 'invalid');
    }
    return this.#connect(row, { ...config, url }, headers, false);
  }

  /** The browser came back from a sign-in. False when it didn't work out. */
  async finishSignIn(state: string, answer: SignInAnswer): Promise<boolean> {
    const open = this.#signIns.get(state);
    if (!open || open.isAnswered || !this.#isOpen(open)) return false;
    // Kept until it is done, so that meanwhile it doesn't count as left.
    open.isAnswered = true;
    const { tenantId, connectorId } = open;
    try {
      const signIn = await open.finish(answer);
      const { name } = await this.#row(tenantId, connectorId);
      const { access_token: value } = signIn.tokens;
      const permissions = mcpPermissions(
        name,
        await this.#clients.tools({
          transport: 'http',
          url: signIn.serverUrl,
          headers: {},
          token: { current: async () => value, renew: async () => undefined },
        }),
      );
      await transaction(this.deps.db, async (tx) => {
        const row = await this.#lockedRow(tx, tenantId, connectorId);
        // The user disconnected it, or started another sign-in, meanwhile.
        if (this.#signIns.get(state) !== open) throw new Error('No longer wanted');
        const config = httpConfig(row);
        const signInId = await this.deps.vault.put(tx, tenantId, JSON.stringify(signIn));
        // After the new one is saved: with no secret left, the vault would make a new master key.
        if (config.signInId) await this.deps.vault.delete(tx, tenantId, config.signInId);
        await tx.db
          .updateTable('connectors')
          .set({
            status: 'active',
            config: JSON.stringify({ ...config, signInId }),
            permissions: JSON.stringify(permissions),
            updated_at: this.deps.clock.now(),
          })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', connectorId)
          .execute();
      });
    } catch (error) {
      // The type only: a server's error may quote what it was sent.
      const reason = error instanceof Error ? error.name : 'unknown';
      log.warn('connectors.sign_in_failed', { connectorId, error: reason });
      const row = await this.#rows(tenantId).where('id', '=', connectorId).executeTakeFirst();
      if (row && this.#signIns.get(state) === open) await this.#fail(row);
      return false;
    } finally {
      this.#signIns.delete(state);
    }
    // One opened before this sign-in doesn't use it. Not sooner: one still opening may be waiting
    // for the database, which the transaction holds.
    await this.#clients.close(connectorId);
    return true;
  }

  /** Sign-ins left open too long, or by an engine that has stopped, have failed. */
  async dropLeftSignIns(tenantId: string): Promise<void> {
    for (const [state, open] of this.#signIns) {
      if (!this.#isOpen(open)) this.#signIns.delete(state);
    }
    const pending = await this.#rows(tenantId)
      .where('kind', '=', 'mcp')
      .where('status', '=', 'pending')
      .execute();
    for (const row of pending) {
      if (!this.#openSignIn(row.id)) await this.#fail(row);
    }
  }

  /** The page that finishes a connector's sign-in, while one is open. */
  signInUrl(connectorId: string): string | undefined {
    const open = this.#openSignIn(connectorId);
    return open?.isAnswered ? undefined : open?.url;
  }

  /** Call a tool of a connected server. */
  async call(
    account: ConnectorRow,
    tool: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const row = await this.#activeRow(account);
    // Read again once the connection is known to `disconnect`, which may have come first.
    const target = async () => {
      const now = await this.#activeRow(account);
      if (now.secret_id !== row.secret_id) {
        throw new Error(`${row.name} was just given another key. Try again`);
      }
      return this.#target(now);
    };
    try {
      return await this.#clients.call(connectionOf(row), target, tool, input, signal);
    } catch (error) {
      if (!(error instanceof SignInNeededError)) throw error;
      await this.#clients.close(connectionOf(row));
      if (!row.secret_id) this.#refusals.set(row.id, error.challenge);
      await this.#fail(row);
      throw new Error(userNeeded(row), { cause: error });
    }
  }

  /** Let go of a server that is being disconnected. */
  async disconnect(row: ConnectorRow): Promise<void> {
    this.#dropSignIn(row.id);
    this.#refusals.delete(row.id);
    await this.#clients.close(connectionOf(row));
  }

  close(): Promise<void> {
    return this.#clients.closeAll();
  }

  /**
   * Read the server's tools and keep it, or keep it pending while the user signs in. An account
   * kept from before always signs in: some servers show anyone their tools, and refuse the calls.
   */
  async #connect(
    row: ConnectorRow,
    config: McpConfig,
    values: Record<string, string>,
    isNew: boolean,
  ): Promise<Connector> {
    const hasValues = Object.keys(values).length > 0;
    const isMove = (from: ConnectorRow) =>
      !isNew && config.transport === 'http' && httpConfig(from).url !== config.url;
    let permissions = NO_PERMISSIONS;
    let signIn: StartedSignIn | undefined;
    try {
      const target = targetOf(config, values);
      permissions = mcpPermissions(row.name, await this.#clients.tools(target));
      if (!isNew && !hasValues) {
        // What another server asked for means nothing to this one.
        const asked = isMove(row) ? undefined : this.#refusals.get(row.id);
        throw new SignInNeededError(asked ?? {});
      }
    } catch (error) {
      if (!(error instanceof SignInNeededError) || config.transport !== 'http') throw error;
      if (hasValues) throw new ConnectorError(`${row.name} didn’t accept that key`, 'invalid');
      signIn = await this.#startSignIn(row.name, config.url, error);
    }
    const now = this.deps.clock.now();
    // While the row is still held, so that the sign-in kept is always that of the row saved last.
    const keepSignIn = () => {
      this.#dropSignIn(row.id);
      if (!signIn) return;
      this.#signIns.set(signIn.state, {
        ...signIn,
        tenantId: row.tenant_id,
        connectorId: row.id,
        startedAt: now,
        isAnswered: false,
      });
    };
    let replaced = row;
    const saved = await transaction(this.deps.db, async (tx) => {
      // The last sign-in may have finished, or the user renamed it, since it was read.
      const current = isNew ? row : await this.#lockedRow(tx, row.tenant_id, row.id);
      replaced = current;
      const isMoved = isMove(current);
      if (isMoved && !hasAccount(row) && hasAccount(current)) {
        throw new ConnectorError(`${row.name} was just connected. Try again`, 'conflict');
      }
      const wasSignedIn = (!isNew && !isMoved && hasAccount(current)) || undefined;
      const next: ConnectorRow = {
        ...current,
        status: signIn ? 'pending' : 'active',
        config: JSON.stringify({ ...config, signInId: undefined, wasSignedIn }),
        secret_id: hasValues
          ? await this.deps.vault.put(tx, row.tenant_id, JSON.stringify(values))
          : null,
        // While the user signs in again, what it could do before is still worth showing.
        permissions: signIn && !isMoved ? current.permissions : JSON.stringify(permissions),
        updated_at: now,
      };
      // After the new one is saved, as in `finishSignIn`.
      for (const id of secretsOf(current)) await this.deps.vault.delete(tx, row.tenant_id, id);
      const { id: _id, tenant_id: _tenant, created_at: _created, ...change } = next;
      if (isNew) {
        await tx.db.insertInto('connectors').values(next).execute();
        await this.deps.projects.enableConnector(tx, row.tenant_id, next, undefined);
        keepSignIn();
        return next;
      }
      await tx.db
        .updateTable('connectors')
        .set(change)
        .where('tenant_id', '=', row.tenant_id)
        .where('id', '=', row.id)
        .execute();
      if (isMoved) this.#refusals.delete(row.id);
      keepSignIn();
      return next;
    });
    if (!isNew) await this.#clients.close(connectionOf(replaced));
    return { ...connectorFromRow(saved), signInUrl: signIn?.url };
  }

  /** What a registry server's entry makes of new answers, for an account there already. */
  async #registryRequest(row: ConnectorRow, inputs: Record<string, string>) {
    const entry = await this.deps.registry.entry(row.key.replace(/^mcp:/, ''));
    if (!entry) throw new ConnectorError('That connector is no longer available', 'not-found');
    const request = requestFor(entry, inputs);
    if (entry.urlTemplate && request.url !== httpConfig(row).url) {
      throw new ConnectorError('To use another choice, connect another account', 'invalid');
    }
    return request;
  }

  async #startSignIn(
    name: string,
    url: string,
    { challenge }: SignInNeededError,
  ): Promise<StartedSignIn> {
    const { startSignIn } = await import('./mcp-sign-in.js');
    try {
      return await startSignIn(name, url, challenge, this.deps.signInReturnUrl());
    } catch (error) {
      if (error instanceof ConnectorError) throw error;
      throw new McpUnreachableError(`Could not start signing in to ${name}`, { cause: error });
    }
  }

  async #target(row: ConnectorRow): Promise<McpTarget> {
    const config = configOf(row);
    const values = row.secret_id
      ? parseJson(SecretValues, await this.deps.vault.get(row.tenant_id, row.secret_id), 'secrets')
      : {};
    const target = targetOf(config, values);
    const isSignedIn = config.transport === 'http' && config.signInId !== undefined;
    return target.transport === 'http' && isSignedIn
      ? { ...target, token: this.#token(row) }
      : target;
  }

  /** Read from the vault each time, so every request has the newest. */
  #token({ tenant_id: tenantId, id }: ConnectorRow): AccessToken {
    return {
      current: async () => (await this.#signIn(tenantId, id)).signIn.tokens.access_token,
      renew: (refused) => {
        // Not by account alone: a newer sign-in must not wait for the last one's renewal.
        const key = `${id} ${refused}`;
        const renewal =
          this.#renewals.get(key) ??
          this.#renew(tenantId, id, refused).finally(() => this.#renewals.delete(key));
        this.#renewals.set(key, renewal);
        return renewal;
      },
    };
  }

  async #renew(tenantId: string, id: string, refused: string): Promise<string | undefined> {
    const { signInId, signIn } = await this.#signIn(tenantId, id);
    // Another call renewed it since this one was sent.
    if (signIn.tokens.access_token !== refused) return signIn.tokens.access_token;
    const { renewSignIn } = await import('./mcp-sign-in.js');
    const renewed = await renewSignIn(signIn);
    if (!renewed) return undefined;
    await transaction(this.deps.db, (tx) =>
      this.deps.vault.replace(tx, tenantId, signInId, JSON.stringify(renewed)),
    );
    return renewed.tokens.access_token;
  }

  async #signIn(tenantId: string, id: string) {
    const { signInId } = httpConfig(await this.#row(tenantId, id));
    if (!signInId) throw new ConnectorError('Not signed in', 'conflict');
    const { SignIn } = await import('./mcp-sign-in.js');
    const signIn = parseJson(SignIn, await this.deps.vault.get(tenantId, signInId), 'secrets');
    return { signInId, signIn };
  }

  #newRow(
    tenantId: string,
    server: { id: string; key: string; name: string; label: string; config: McpConfig },
  ): ConnectorRow {
    const now = this.deps.clock.now();
    return {
      ...server,
      tenant_id: tenantId,
      kind: 'mcp',
      status: 'pending',
      config: JSON.stringify(server.config),
      secret_id: null,
      permissions: JSON.stringify(NO_PERMISSIONS),
      created_at: now,
      updated_at: now,
    };
  }

  /** One the browser came back from in time is open until it is done. */
  #isOpen(open: OpenSignIn): boolean {
    return open.isAnswered || this.deps.clock.now() - open.startedAt < SIGN_IN_WINDOW_MS;
  }

  #openSignIn(connectorId: string): OpenSignIn | undefined {
    return [...this.#signIns.values()].find(
      (open) => open.connectorId === connectorId && this.#isOpen(open),
    );
  }

  #dropSignIn(connectorId: string): void {
    for (const [state, open] of this.#signIns) {
      if (open.connectorId === connectorId) this.#signIns.delete(state);
    }
  }

  #rows(tenantId: string) {
    return this.deps.db.kysely
      .selectFrom('connectors')
      .selectAll()
      .where('tenant_id', '=', tenantId);
  }

  async #row(tenantId: string, id: string): Promise<ConnectorRow> {
    const row = await this.#rows(tenantId).where('id', '=', id).executeTakeFirst();
    if (!row) throw new ConnectorError('Connector not found', 'not-found');
    return row;
  }

  /** As it is now: an agent at work has its tools from before, and the user may have signed in. */
  async #activeRow({ tenant_id: tenantId, id }: ConnectorRow): Promise<ConnectorRow> {
    const row = await this.#row(tenantId, id);
    if (row.status !== 'active') throw new Error(userNeeded(row));
    return row;
  }

  /** The connector, held until the transaction ends. */
  async #lockedRow(tx: Tx, tenantId: string, id: string): Promise<ConnectorRow> {
    const query = tx.db
      .selectFrom('connectors')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id);
    // SQLite needs no row lock: its write transactions are already exclusive.
    const row = await (tx.dialect === 'postgres' ? query.forUpdate() : query).executeTakeFirst();
    if (!row) throw new ConnectorError('Connector not found', 'not-found');
    return row;
  }

  /** Unless it has changed since it was read, as when the user started another sign-in. */
  async #fail(row: ConnectorRow): Promise<void> {
    await this.deps.db.kysely
      .updateTable('connectors')
      .set({ status: 'failed', updated_at: this.deps.clock.now() })
      .where('tenant_id', '=', row.tenant_id)
      .where('id', '=', row.id)
      .where('updated_at', '=', row.updated_at)
      .execute();
  }
}

/** Another key makes another connection, so calls with the old one can't disturb the new one's. */
const connectionOf = (row: ConnectorRow) => row.secret_id ?? row.id;

/** What an agent hears when only the user can make a server take its calls again. */
const userNeeded = ({ name, secret_id: key }: ConnectorRow) =>
  key
    ? `${name} doesn't accept its key. The user needs to replace it, in tippi's Connectors page`
    : `The user needs to sign in to ${name}, in tippi's Connectors page`;

function configOf(row: ConnectorRow): McpConfig {
  return parseJson(McpConfig, row.config, 'connectors.config');
}

function httpConfig(row: ConnectorRow): HttpConfig {
  const config = configOf(row);
  if (config.transport !== 'http') throw new Error(`Connector ${row.id} runs a command`);
  return config;
}

function targetOf(config: McpConfig, values: Record<string, string>): McpTarget {
  return config.transport === 'http'
    ? { transport: 'http', url: config.url, headers: values }
    : { transport: 'stdio', command: config.command, args: config.args, env: values };
}

/** The user has been let in with it, so it stands for their account on that server. */
function hasAccount(row: ConnectorRow): boolean {
  const config = configOf(row);
  const wasSignedIn = config.transport === 'http' && config.wasSignedIn === true;
  return wasSignedIn || secretsOf(row).length > 0;
}

/** Its vault entries, to delete with it. */
export function secretsOf(row: ConnectorRow): string[] {
  const config = configOf(row);
  const signInId = config.transport === 'http' ? config.signInId : undefined;
  return [row.secret_id, signInId].filter((id) => id != null);
}
