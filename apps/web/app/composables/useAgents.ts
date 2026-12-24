import type { Agent, ChatActivity, RoleSummary } from '@tippi/protocol';

/** Hired agents, shared across the app and refreshed after changes. */
export function useAgents() {
  const agents = useState<Agent[]>('agents', () => []);
  const loaded = useState('agents-loaded', () => false);
  const refresh = async () => {
    agents.value = await useTippi().agents.list();
    loaded.value = true;
  };
  /** Agents let go since: what they wrote still says who did. */
  const gone = useState<Record<string, Agent>>('agents-gone', () => ({}));
  const find = (id: string | null) =>
    id === null ? undefined : (agents.value.find((agent) => agent.id === id) ?? gone.value[id]);
  const nameOf = (id: string | null) => find(id)?.name;
  /** Read the agents the list of hired ones doesn't have. */
  const loadGone = async (ids: string[]) => {
    const missing = [...new Set(ids)].filter((id) => !find(id));
    const found = await Promise.all(missing.map((id) => useTippi().agents.get(id)));
    for (const agent of found) gone.value[agent.id] = agent;
  };
  return { agents, loaded, refresh, find, nameOf, loadGone };
}

/** What an agent is doing now, from its chats. Waiting on the user outranks working. */
export function useAgentActivity() {
  const { sessions } = useSessions();
  const { activity } = useChatStatus();
  return (agentId: string): ChatActivity | undefined => {
    const states = sessions.value
      .filter((session) => session.agentId === agentId)
      .map((session) => activity.value[session.id]);
    if (states.includes('waiting')) return 'waiting';
    return states.includes('running') ? 'running' : undefined;
  };
}

let rolesLoading: Promise<void> | undefined;

/** The role templates, read once: they only change with the app. */
export function useRoles() {
  const roles = useState<RoleSummary[]>('roles', () => []);
  function load() {
    rolesLoading ??= useTippi()
      .roles.list()
      .then((list) => {
        roles.value = list;
      })
      .catch((error: unknown) => {
        rolesLoading = undefined;
        throw error;
      });
    return rolesLoading;
  }
  const roleOf = (agent: Agent) => roles.value.find((role) => role.id === agent.roleId);
  return { roles, load, roleOf };
}
