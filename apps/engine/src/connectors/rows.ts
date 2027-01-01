import {
  type Connector,
  ConnectorKind,
  ConnectorPermissions,
  ConnectorStatus,
} from '@tippi/protocol';
import { z } from 'zod';
import { parseJson } from '../db/json.js';
import type { ConnectorRow } from '../db/schema.js';
import { StoredPermissions } from './connector-tools.js';

/** Which Composio account a toolkit connector uses. */
export const ComposioConfig = z.object({ toolkit: z.string(), accountId: z.string() });
/** How to reach an MCP server; header and environment values live in the vault. */
export const McpConfig = z.discriminatedUnion('transport', [
  z.object({
    transport: z.literal('http'),
    url: z.string(),
    /** From the tippi Registry. */
    logo: z.string().optional(),
    /** Vault entry with the user's sign-in to the server. */
    signInId: z.string().optional(),
    /** The user was signed in here before, though the sign-in itself is gone. */
    wasSignedIn: z.boolean().optional(),
  }),
  z.object({ transport: z.literal('stdio'), command: z.string(), args: z.array(z.string()) }),
]);
export type McpConfig = z.infer<typeof McpConfig>;

/** How long a sign-in in progress is left to finish before a new one may take its place. */
export const SIGN_IN_WINDOW_MS = 10 * 60_000;

/**
 * A sign-in that failed or was left is tried again in place, so tries don't pile up. One still in
 * progress, perhaps in another window, keeps its row and gets to finish.
 */
export function rowToRetry(accounts: readonly ConnectorRow[], now: number) {
  return accounts.find(
    (row) =>
      row.status !== 'active' &&
      (row.status !== 'pending' || now - Number(row.updated_at) > SIGN_IN_WINDOW_MS),
  );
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

/** A connector as the API shows it: declared permissions, never secrets. */
export function connectorFromRow(row: ConnectorRow): Connector {
  const kind = ConnectorKind.parse(row.kind);
  let detail: string;
  let logo: string | undefined;
  let hasKey = false;
  if (kind === 'composio') {
    detail = `Composio · ${parseJson(ComposioConfig, row.config, 'connectors.config').toolkit}`;
  } else {
    const config = parseJson(McpConfig, row.config, 'connectors.config');
    detail = config.transport === 'http' ? config.url : [config.command, ...config.args].join(' ');
    if (config.transport === 'http') {
      logo = config.logo;
      hasKey = row.secret_id !== null;
    }
  }
  return {
    id: row.id,
    key: row.key,
    kind,
    name: row.name,
    label: row.label,
    status: ConnectorStatus.parse(row.status),
    detail,
    permissions: ConnectorPermissions.parse(
      parseJson(StoredPermissions, row.permissions, 'connectors.permissions'),
    ),
    ...(hasKey && { hasKey }),
    ...(logo && { logo }),
    createdAt: Number(row.created_at),
  };
}
