import type { Session } from '@tippi/protocol';

/** The menu items that move a chat, with its files, to another project. They follow the chat as it changes. */
export function useMoveTargets(session: () => Session) {
  const tippi = useTippi();
  const { projects } = useProjects();
  const { refresh } = useSessions();
  const { nameOf } = useAgents();
  const { activity } = useChatStatus();
  const { attempt } = useProjectActions();
  const { remember } = usePreferences();

  async function move(id: string, projectId: string) {
    const moved = await attempt('Could not move the chat', async () => {
      await tippi.sessions.move(id, projectId);
      return true;
    });
    if (!moved) return;
    // Shows in the sidebar where it went.
    remember({ openProjects: { [projectId]: true } });
    await attempt('Could not load the chats', refresh);
  }

  return computed(() => {
    const { id, agentId } = session();
    return moveTargets(session(), {
      projects: projects.value,
      activity: activity.value[id],
      agentName: nameOf(agentId),
      move: (projectId) => move(id, projectId),
    });
  });
}
