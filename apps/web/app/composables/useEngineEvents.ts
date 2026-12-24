import type { ServerEvent } from '@tippi/protocol';
import { subscribeEvents } from '@tippi/sdk';

type Listener = (event: ServerEvent) => void;
const listeners = new Set<Listener>();
let started = false;

/** Whether the live event stream is connected. */
export const useEngineConnected = () => useState('engine-connected', () => false);

/** Listen to engine events for the life of the calling component. One socket serves the app. */
export function useEngineEvents(listener: Listener): void {
  const connected = useEngineConnected();
  if (!started) {
    started = true;
    subscribeEvents({
      fetch: phoneFetch,
      onEvent: (event) => {
        for (const each of listeners) each(event);
      },
      onStatus: (isConnected) => {
        connected.value = isConnected;
      },
    });
  }
  listeners.add(listener);
  onScopeDispose(() => listeners.delete(listener));
}
