import type { Session, UpdateSession } from '@tippi/protocol';
import { describe, expect, it, vi } from 'vitest';
import { computed, type Ref, ref } from 'vue';

// The composable uses Nuxt auto-imports; stand in the few it needs.
const states = new Map<string, Ref<unknown>>();
const engine = new Map<string, Session>();
const discardedDrafts: string[] = [];
/** Lists that answer late, by project ('' for the latest of all). */
const slow = new Set<string>();
/** Chats the latest of all leaves out: only their project's own list has them. */
const older = new Set<string>();
vi.stubGlobal('onPhone', false);
vi.stubGlobal('computed', computed);
vi.stubGlobal('discardDraft', (id: string) => discardedDrafts.push(id));
vi.stubGlobal('useState', (key: string, init: () => unknown) => {
  if (!states.has(key)) states.set(key, ref(init()));
  return states.get(key);
});
vi.stubGlobal('useTippi', () => ({
  sessions: {
    list: async (query: { projectId?: string } = {}) => {
      if (slow.has(query.projectId ?? '')) await new Promise((done) => setTimeout(done, 5));
      return [...engine.values()].filter((session) =>
        query.projectId ? session.projectId === query.projectId : !older.has(session.id),
      );
    },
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
const { unreadProjects } = await import('../app/composables/useProjects.js');

const chat = (id: string, updatedAt: number): Session => ({
  id,
  projectId: 'w',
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
    states.clear();
    const { sessions, listed, isKnown, refresh, update } = useSessions();
    expect(isKnown.value).toBe(false);
    await refresh();
    expect(isKnown.value).toBe(true);
    expect(listed.value.map((session) => session.id)).toEqual(['s2', 's1']);

    await update('s2', { archived: true });
    expect(listed.value.map((session) => session.id)).toEqual(['s1']);
    expect(sessions.value.find((session) => session.id === 's2')?.archivedAt).toBe(5);

    await update('s1', { title: 'Launch plan' });
    expect(listed.value[0]?.title).toBe('Launch plan');
    await update('s2', { archived: false });
    expect(listed.value.map((session) => session.id)).toEqual(['s2', 's1']);
  });

  it('drops a chat deleted here, or in another app, with its unsent draft', async () => {
    engine.set('s3', chat('s3', 30));
    const { sessions, refresh, remove, forget } = useSessions();
    await refresh();
    await remove('s3');
    expect(engine.has('s3')).toBe(false);
    expect(sessions.value.map((session) => session.id)).not.toContain('s3');
    forget('s1');
    expect(sessions.value.map((session) => session.id)).toEqual(['s2']);
    expect(discardedDrafts).toEqual(['s3', 's1']);
  });

  it('marks a project as a chat in it turns unread, until its last one is read (TP-337)', () => {
    states.clear();
    const { listed, upsert } = useSessions();
    const unread = computed(() => [...unreadProjects(listed.value, '/')]);
    upsert(chat('s1', 10));
    upsert(chat('s2', 20));
    expect(unread.value).toEqual([]);
    // Each `session` event brings the chat as it is now.
    upsert({ ...chat('s1', 30), unread: true });
    upsert({ ...chat('s2', 40), unread: true });
    expect(unread.value).toEqual(['w']);
    upsert(chat('s1', 30));
    expect(unread.value).toEqual(['w']);
    upsert(chat('s2', 40));
    expect(unread.value).toEqual([]);
    upsert({ ...chat('s2', 50), unread: true, archivedAt: 60 });
    expect(unread.value).toEqual([]);
  });

  describe('while lists are on their way', () => {
    const inProject = (id: string, projectId: string, updatedAt: number) => ({
      ...chat(id, updatedAt),
      projectId,
    });

    it('keeps every project’s chats when several load at once', async () => {
      states.clear();
      engine.clear();
      engine.set('g1', inProject('g1', 'general', 1));
      engine.set('p1', inProject('p1', 'site', 2));
      slow.add('general');
      const { listed, loadProject } = useSessions();
      await Promise.all([loadProject('general'), loadProject('site')]);
      expect(listed.value.map((session) => session.id)).toEqual(['p1', 'g1']);
      slow.clear();
    });

    it('keeps the chats of a project that loaded during a refresh', async () => {
      states.clear();
      engine.clear();
      engine.set('new', inProject('new', 'general', 9));
      engine.set('old', inProject('old', 'site', 1));
      older.add('old');
      slow.add('');
      const { listed, refresh, loadProject } = useSessions();
      await Promise.all([refresh(), loadProject('site')]);
      expect(listed.value.map((session) => session.id)).toEqual(['new', 'old']);
      slow.clear();
      older.clear();
    });
  });
});
