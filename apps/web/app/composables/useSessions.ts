import type { Session, UpdateSession } from '@tippi/protocol';

/**
 * Chat sessions, most recently active first, kept live by `session` events. Archived ones stay
 * known, for their open tabs, but only `listed` ones show in the sidebar and search.
 */
export function useSessions() {
  const sessions = useState<Session[]>('sessions', () => []);
  const listed = computed(() => sessions.value.filter((session) => session.archivedAt === null));
  const latestFirst = (list: Session[]) => list.sort((a, b) => b.updatedAt - a.updatedAt);
  const refresh = async () => {
    // The engine sends archived chats after the rest.
    sessions.value = latestFirst(await useTippi().sessions.list());
  };
  const upsert = (session: Session) => {
    const others = sessions.value.filter((each) => each.id !== session.id);
    sessions.value = latestFirst([session, ...others]);
  };
  /** Rename a chat, or archive it or bring it back. */
  const update = async (id: string, change: UpdateSession) => {
    upsert(await useTippi().sessions.update(id, change));
  };
  /** A chat deleted, here or in another app. */
  const forget = (id: string) => {
    sessions.value = sessions.value.filter((session) => session.id !== id);
  };
  /** Delete a chat for good, with its files and scheduled jobs. */
  const remove = async (id: string) => {
    await useTippi().sessions.remove(id);
    forget(id);
  };
  return { sessions, listed, refresh, upsert, update, forget, remove };
}
