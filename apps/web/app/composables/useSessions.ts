import type { Session } from '@tippi/protocol';

/** Chat sessions for the sidebar, most recently active first, kept live by `session` events. */
export function useSessions() {
  const sessions = useState<Session[]>('sessions', () => []);
  const refresh = async () => {
    sessions.value = await useTippi().sessions.list();
  };
  const upsert = (session: Session) => {
    const others = sessions.value.filter((each) => each.id !== session.id);
    sessions.value = [session, ...others].sort((a, b) => b.updatedAt - a.updatedAt);
  };
  return { sessions, refresh, upsert };
}
