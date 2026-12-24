import type { ServerEvent } from '@tippi/protocol';
import { subscribeEvents } from '@tippi/sdk';

type Listener = (event: ServerEvent) => void;
/** Connecting takes a moment, and again after a phone was put away: no reason to say so. */
const OFFLINE_AFTER_MS = 5_000;

const listeners = new Set<Listener>();
let started = false;
let offlineTimer: ReturnType<typeof setTimeout> | undefined;
// Not useState: the engine's client asks for this outside any component.
const connected = ref(false);
const offline = ref(false);

function setConnected(isConnected: boolean) {
  connected.value = isConnected;
  clearTimeout(offlineTimer);
  offlineTimer = undefined;
  if (isConnected) offline.value = false;
  else offlineTimer = setTimeout(() => (offline.value = true), OFFLINE_AFTER_MS);
}

/** Whether the live event stream is connected. */
export const useEngineConnected = () => connected;
/** Whether it has been away long enough to tell the user. */
export const useEngineOffline = () => readonly(offline);

/** Listen to engine events for the life of the calling component. One socket serves the app. */
export function useEngineEvents(listener: Listener): void {
  if (!started) {
    started = true;
    setConnected(false);
    subscribeEvents({
      fetch: phoneLinkFetch,
      onEvent: (event) => {
        for (const each of listeners) each(event);
      },
      onStatus: (isConnected) => {
        // Told again at each failed try, which doesn't start the wait over.
        if (isConnected !== connected.value) setConnected(isConnected);
      },
    });
  }
  listeners.add(listener);
  onScopeDispose(() => listeners.delete(listener));
}
