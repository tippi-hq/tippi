import type { DeviceLink, DeviceLinkOptions } from '@tippi/relay-client';

export type RelayLink = Pick<
  DeviceLink,
  | 'createPairingCode'
  | 'createTypedCode'
  | 'withdrawCodes'
  | 'cancelPairing'
  | 'send'
  | 'unpair'
  | 'close'
>;

/** What the engine needs of tippi cloud's client. Tests stand in for it, without a network. */
export interface RelayClient {
  /** A new identity, as text to keep in the vault. */
  createIdentity(): Promise<string>;
  /** Connects and signs in with a saved identity. */
  connect(identity: string, options: Omit<DeviceLinkOptions, 'identity'>): Promise<RelayLink>;
}

/** Loaded on first use, because most launches have no phone and the engine must start fast. */
export const relayClient: RelayClient = {
  async createIdentity() {
    const { createIdentity, exportIdentity } = await import('@tippi/relay-client');
    return exportIdentity(await createIdentity());
  },
  async connect(identity, options) {
    const { DeviceLink, importIdentity } = await import('@tippi/relay-client');
    return DeviceLink.connect({ ...options, identity: await importIdentity(identity) });
  },
};

/** The relay client's own error code. Read by its shape, so the module stays unloaded until needed. */
export function codeOf(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.name !== 'LinkError' || !('code' in error))
    return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}
