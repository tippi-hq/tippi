import type { Message } from '@tippi/protocol';
import { expect, it } from 'vitest';
import { withArrived } from '../app/composables/chatMessages.js';

const message = (id: string, updatedAt: number, content = '') =>
  ({ id, updatedAt, content }) as Message;

it('keeps a message that came after the engine had read the chat', () => {
  const read = [message('a', 1)];
  expect(withArrived(read, [message('b', 2)]).map(({ id }) => id)).toEqual(['a', 'b']);
});

it('shows the copy of a message that changed last', () => {
  const read = [message('a', 2, 'read'), message('b', 2, 'read')];
  const arrived = [message('a', 1, 'arrived'), message('b', 3, 'arrived')];
  expect(withArrived(read, arrived).map(({ content }) => content)).toEqual(['read', 'arrived']);
});
