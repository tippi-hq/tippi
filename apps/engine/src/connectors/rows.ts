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
  z.object({ transport: z.literal('http'), url: z.string() }),
  z.object({ transport: z.literal('stdio'), command: z.string(), args: z.array(z.string()) }),
]);

/** A connector as the API shows it: declared permissions, never secrets. */
export function connectorFromRow(row: ConnectorRow): Connector {
  const kind = ConnectorKind.parse(row.kind);
  let detail: string;
  if (kind === 'composio') {
    detail = `Composio · ${parseJson(ComposioConfig, row.config, 'connectors.config').toolkit}`;
  } else {
    const config = parseJson(McpConfig, row.config, 'connectors.config');
    detail = config.transport === 'http' ? config.url : [config.command, ...config.args].join(' ');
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
    createdAt: Number(row.created_at),
  };
}
