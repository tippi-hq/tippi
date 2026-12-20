import type { Connector } from '@tippi/protocol';

/** An account as lists show it: "Gmail · work", or just "Gmail" while it has no label. */
export const accountName = (connector: Pick<Connector, 'name' | 'label'>) =>
  connector.label ? `${connector.name} · ${connector.label}` : connector.name;
