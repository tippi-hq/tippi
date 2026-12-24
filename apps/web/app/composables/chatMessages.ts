import type { Message } from '@tippi/protocol';

/**
 * What the engine answered, with what it said while the answer was on its way: the answer may have
 * been written before that. Of two copies of a message, the one changed last counts.
 */
export function withArrived(read: readonly Message[], arrived: readonly Message[]): Message[] {
  const all = new Map(read.map((message) => [message.id, message]));
  for (const message of arrived) {
    const known = all.get(message.id);
    // In the same moment, the answer's copy has more of a reply that is being written.
    if (!known || known.updatedAt < message.updatedAt) all.set(message.id, message);
  }
  return [...all.values()];
}
