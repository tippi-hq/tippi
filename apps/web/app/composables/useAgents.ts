import type { Agent } from '@dotkin/protocol';

/** Hired agents, shared across the app and refreshed after changes. */
export function useAgents() {
  const agents = useState<Agent[]>('agents', () => []);
  const loaded = useState('agents-loaded', () => false);
  const refresh = async () => {
    agents.value = await useDotkin().agents.list();
    loaded.value = true;
  };
  return { agents, loaded, refresh };
}
