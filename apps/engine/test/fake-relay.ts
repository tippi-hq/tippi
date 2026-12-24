import type { RelayClient, RelayLink } from '../src/phones/relay-client.js';

type Options = Parameters<RelayClient['connect']>[1];

export function linkError(code: string): Error {
  return Object.assign(new Error(code), { name: 'LinkError', code });
}

/** One signed-in connection, which a test drives from the relay's side. Its codes really end. */
export class FakeLink implements RelayLink {
  codes = 0;
  closed = false;
  /** Codes that still let a device start pairing. */
  readonly #open = new Set<string>();
  #withdrawals = 0;
  /** Devices that used a code and haven't finished. */
  readonly #pairing = new Set<string>();
  readonly sent: { peer: string; message: unknown }[] = [];
  readonly unpaired: string[] = [];
  /** What the relay answers instead of doing it. */
  refuse: Partial<Record<'code' | 'cancel' | 'send' | 'unpair', string>> = {};
  /** Runs before the relay answers a request for a code. */
  beforeCode: () => Promise<void> = async () => undefined;
  /** Runs before the relay answers that it told a device it was unpaired. */
  beforeUnpair: () => Promise<void> = async () => undefined;

  constructor(readonly options: Options) {}

  async createPairingCode(): Promise<string> {
    return this.#newCode((count) => `tippi://pair?code=${count}`);
  }

  async createTypedCode(): Promise<string> {
    return this.#newCode((count) => `KQOMX-WITP${String.fromCharCode(64 + count)}`);
  }

  withdrawCodes(): void {
    this.#withdrawals += 1;
    this.#open.clear();
  }

  async cancelPairing(): Promise<void> {
    this.withdrawCodes();
    this.#check('cancel');
    // Like the real one: a device that was pairing again loses its old pairing too.
    const peers = [...this.#pairing];
    this.#pairing.clear();
    for (const peer of peers) await this.options.peers.delete(peer);
  }

  async send(peer: string, message: Uint8Array): Promise<void> {
    this.#check('send');
    this.sent.push({ peer, message: JSON.parse(new TextDecoder().decode(message)) });
  }

  async unpair(peer: string): Promise<void> {
    // Forgotten first, whatever the relay says, and a pairing under way ends too.
    this.#pairing.delete(peer);
    await this.options.peers.delete(peer);
    await this.beforeUnpair();
    this.#check('unpair');
    this.unpaired.push(peer);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const peer of this.#pairing) this.options.onPairingFailed?.(peer);
    this.options.onClosed?.();
  }

  /** A device uses a code. Returns whether it still worked. */
  use(peer: string, code: string | null): boolean {
    if (this.closed || code === null || !this.#open.delete(code)) return false;
    this.#pairing.add(peer);
    this.options.onCodeUsed?.(peer);
    return true;
  }

  /** A device that used a code finishes pairing. Returns whether it was still allowed to. */
  async finish(peer: string, secret = new Uint8Array(32).fill(7)): Promise<boolean> {
    if (this.closed || !this.#pairing.delete(peer)) return false;
    await this.options.peers.set(peer, secret);
    if (this.closed) {
      await this.options.peers.delete(peer);
      return false;
    }
    this.options.onPaired?.(peer);
    return true;
  }

  /** The client gives up on a device that used a code. */
  async giveUp(peer: string): Promise<void> {
    this.#pairing.delete(peer);
    await this.options.peers.delete(peer);
    this.options.onPairingFailed?.(peer);
  }

  /** A device that used a code gives up, or a paired one unpairs. */
  async leave(peer: string): Promise<void> {
    const wasPairing = this.#pairing.delete(peer);
    await this.options.peers.delete(peer);
    if (wasPairing) this.options.onPairingFailed?.(peer);
    this.options.onUnpaired?.(peer);
  }

  async hear(peer: string, message: unknown): Promise<void> {
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    await this.options.onMessage(peer, new TextEncoder().encode(text));
  }

  async #newCode(textOf: (count: number) => string): Promise<string> {
    const before = this.#withdrawals;
    await this.beforeCode();
    this.#check('code');
    if (this.#withdrawals !== before) throw linkError('code_withdrawn');
    this.codes += 1;
    const code = textOf(this.codes);
    this.#open.add(code);
    return code;
  }

  #check(what: keyof FakeLink['refuse']): void {
    const code = this.closed ? 'closed' : this.refuse[what];
    if (code) throw linkError(code);
  }
}

/** Stands in for tippi cloud's client: every connection the engine makes is in `links`. */
export function fakeRelay() {
  const links: FakeLink[] = [];
  const identities: string[] = [];
  const state = { reachable: true, made: 0, signIn: async () => {} };
  const client: RelayClient = {
    createIdentity: async () => `identity ${++state.made}`,
    connect: async (identity, options) => {
      identities.push(identity);
      if (!state.reachable) throw linkError('timeout');
      await state.signIn();
      const link = new FakeLink(options);
      links.push(link);
      return link;
    },
  };
  return { client, links, identities, state };
}
