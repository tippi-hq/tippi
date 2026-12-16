import type { Agent, RoleSummary } from '@tippi/protocol';
import type { ChatActivity } from '~/composables/useChatStatus';

/** Hired agents, shared across the app and refreshed after changes. */
export function useAgents() {
  const agents = useState<Agent[]>('agents', () => []);
  const loaded = useState('agents-loaded', () => false);
  const refresh = async () => {
    agents.value = await useTippi().agents.list();
    loaded.value = true;
  };
  return { agents, loaded, refresh };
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
