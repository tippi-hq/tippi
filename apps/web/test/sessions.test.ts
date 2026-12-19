import type { Session, UpdateSession } from '@tippi/protocol';
import { describe, expect, it, vi } from 'vitest';
import { computed, type Ref, ref } from 'vue';

// The composable uses Nuxt auto-imports; stand in the few it needs.
const states = new Map<string, Ref<unknown>>();
const engine = new Map<string, Session>();
vi.stubGlobal('computed', computed);
vi.stubGlobal('useState', (key: string, init: () => unknown) => {
  if (!states.has(key)) states.set(key, ref(init()));
  return states.get(key);
});
vi.stubGlobal('useTippi', () => ({
  sessions: {
    list: async () => [...engine.values()],
    update: async (id: string, change: UpdateSession) => {
      const session = engine.get(id);
      if (!session) throw new Error('Not found');
      const updated = {
        ...session,
        title: change.title ?? session.title,
        archivedAt: change.archived === undefined ? session.archivedAt : change.archived ? 5 : null,
      };
      engine.set(id, updated);
      return updated;
    },
    remove: async (id: string) => {
      engine.delete(id);
    },
  },
}));

const { useSessions } = await import('../app/composables/useSessions.js');

const chat = (id: string, updatedAt: number): Session => ({
  id,
  workspaceId: 'w',
  agentId: 'a',
  title: `Chat ${id}`,
  createdAt: 1,
  updatedAt,
  unread: false,
  archivedAt: null,
});

describe('sessions', () => {
  it('lists only chats that are not archived, and keeps the rest for their open tabs', async () => {
    engine.set('s1', chat('s1', 10));
    engine.set('s2', chat('s2', 20));
    const { sessions, listed, refresh, update } = useSessions();
    await refresh();
    expect(listed.value.map((session) => session.id)).toEqual(['s2', 's1']);

    await update('s2', { archived: true });
    expect(listed.value.map((session) => session.id)).toEqual(['s1']);
    expect(sessions.value.find((session) => session.id === 's2')?.archivedAt).toBe(5);

    await update('s1', { title: 'Launch plan' });
    expect(listed.value[0]?.title).toBe('Launch plan');
    await update('s2', { archived: false });
    expect(listed.value.map((session) => session.id)).toEqual(['s2', 's1']);
  });

  it('drops a chat deleted here, or in another app', async () => {
    engine.set('s3', chat('s3', 30));
    const { sessions, refresh, remove, forget } = useSessions();
    await refresh();
    await remove('s3');
    expect(engine.has('s3')).toBe(false);
    expect(sessions.value.map((session) => session.id)).not.toContain('s3');
    forget('s1');
    expect(sessions.value.map((session) => session.id)).toEqual(['s2']);
  });
});
