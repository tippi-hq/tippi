import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RelayConnection } from '../src/phones/relay-connection.js';
import { FakeLink, linkError } from './fake-relay.js';

/** The pauses, in seconds, before each new connection. */
let pauses: number[];
let links: FakeLink[];
let reachable: boolean;
let connection: RelayConnection;

beforeEach(() => {
  vi.useFakeTimers();
  // The longest each pause can be.
  vi.spyOn(Math, 'random').mockReturnValue(1);
  pauses = [];
  links = [];
  reachable = true;
  let lostAt = 0;
  connection = new RelayConnection({
    open: async (onClosed) => {
      if (!reachable) throw linkError('timeout');
      const peers = { get: async () => undefined, set: async () => {}, delete: async () => {} };
      const options = { relayUrl: 'wss://relay.example.com', peers, onMessage: async () => {} };
      const link = new FakeLink({ ...options, onClosed });
      links.push(link);
      return link;
    },
    onSignedIn: () => undefined,
    onLost: () => {
      lostAt = Date.now();
    },
    retry: () => {
      pauses.push((Date.now() - lostAt) / 1000);
      connection.connect().catch(() => undefined);
    },
  });
});

afterEach(() => {
  connection.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function hangUp(times: number): Promise<void> {
  for (let count = 0; count < times; count++) {
    links.at(-1)?.close();
    await vi.advanceTimersByTimeAsync(30_000);
    // Only the pause: a connection that lasted this long would start the pauses over.
    vi.setSystemTime(Date.now() - 30_000);
  }
}

it('waits longer each time the relay hangs up, but never more than 30 seconds', async () => {
  await connection.connect();
  await hangUp(7);
  expect(pauses).toEqual([1, 2, 4, 8, 16, 30, 30]);
});

it('waits longer each time it can’t connect, too', async () => {
  reachable = false;
  await expect(connection.connect()).rejects.toThrow('timeout');
  await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 8000);
  expect(pauses).toEqual([1, 2, 4, 8]);
});

it('starts over once a connection has lasted', async () => {
  await connection.connect();
  await hangUp(3);
  await vi.advanceTimersByTimeAsync(61_000);
  await hangUp(1);
  expect(pauses.at(-1)).toBe(1);
});

it('doesn’t ask again once it is closed or stopped', async () => {
  await connection.connect();
  links[0]?.close();
  connection.close();
  await vi.advanceTimersByTimeAsync(60_000);
  connection.stop();
  connection.connectLater();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(pauses).toEqual([]);
});
