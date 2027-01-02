import type { Session, UpdateSession } from '@tippi/protocol';

/** `more` over `current`, one per chat, most recently active first. */
export function mergeSessions(current: readonly Session[], more: readonly Session[]): Session[] {
  const ids = new Set(more.map((session) => session.id));
  const others = current.filter((each) => !ids.has(each.id));
  return [...more, ...others].sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Chat sessions, most recently active first, kept live by `session` events. Archived ones stay
 * known, for their open tabs, but only `listed` ones show in the sidebar and search.
 */
export function useSessions() {
  const sessions = useState<Session[]>('sessions', () => []);
  /** Projects shown that loaded their own chats: the latest chats of all projects leave some out. */
  const loaded = useState<string[]>('sessions.projects', () => []);
  /** Until then nobody knows whether there are chats. */
  const isKnown = useState('sessions.known', () => false);
  const listed = computed(() => sessions.value.filter((session) => session.archivedAt === null));
  const tippi = useTippi();
  const refresh = async () => {
    const asked = loaded.value;
    const lists = await Promise.all([
      tippi.sessions.list(),
      ...asked.map((projectId) => tippi.sessions.list({ projectId })),
    ]);
    // A project that loaded its own chats meanwhile keeps them: the lists above may lack them.
    const meanwhile = sessions.value.filter(
      (session) => loaded.value.includes(session.projectId) && !asked.includes(session.projectId),
    );
    sessions.value = [meanwhile, ...lists].reduce<Session[]>(mergeSessions, []);
    isKnown.value = true;
  };
  const upsert = (session: Session) => {
    sessions.value = mergeSessions(sessions.value, [session]);
  };
  const loadProject = async (projectId: string) => {
    if (!loaded.value.includes(projectId)) loaded.value = [...loaded.value, projectId];
    // Merged into the chats as they are once the list is here, not as they were when it was asked.
    const chats = await tippi.sessions.list({ projectId });
    sessions.value = mergeSessions(sessions.value, chats);
  };
  /** Rename a chat, archive it or bring it back, or pin or unpin it. */
  const update = async (id: string, change: UpdateSession) => {
    upsert(await tippi.sessions.update(id, change));
  };
  /** A chat deleted, here or in another app. */
  const forget = (id: string) => {
    sessions.value = sessions.value.filter((session) => session.id !== id);
    discardDraft(id);
    if (onPhone) void dropWaiting(id);
  };
  /** Delete a chat for good, with its files and scheduled jobs. */
  const remove = async (id: string) => {
    await tippi.sessions.remove(id);
    forget(id);
  };
  return { sessions, listed, isKnown, refresh, upsert, loadProject, update, forget, remove };
}
