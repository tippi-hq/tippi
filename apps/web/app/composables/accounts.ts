import type { Connector } from '@tippi/protocol';

/** An account as lists show it: "Gmail · work", or just "Gmail" while it has no label. */
export const accountName = (connector: Pick<Connector, 'name' | 'label'>) =>
  connector.label ? `${connector.name} · ${connector.label}` : connector.name;

/** An MCP server's sign-in ran out or isn't finished: the user can do it again, keeping the account. */
export const canSignIn = (connector: Pick<Connector, 'kind' | 'status' | 'hasKey'>) =>
  connector.kind === 'mcp' && connector.status !== 'active' && !connector.hasKey;

/** An MCP server refused the key it was given: the user can enter another, keeping the account. */
export const needsKey = (connector: Pick<Connector, 'status' | 'hasKey'>) =>
  connector.hasKey === true && connector.status === 'failed';
