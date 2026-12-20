import type { Ref } from 'vue';

/** The side panel's narrowest, and what it always leaves the chat beside it. */
export const PANE_MIN = 280;
export const CHAT_MIN = 450;
/** Until the user sets a width, the browser starts wider: it shows pages, the others lists. */
const BROWSER_WIDTH = 560;
const OTHER_WIDTH = 360;
const KEY = 'tippi.pane-width';

/** `wanted`, kept between the panel's narrowest and what leaves the chat its own in `room`. */
export function fitPaneWidth(wanted: number, room: number): number {
  return Math.round(Math.max(PANE_MIN, Math.min(wanted, room - CHAT_MIN)));
}

function stored(): number | null {
  const value = Number(localStorage.getItem(KEY));
  return Number.isFinite(value) && value >= PANE_MIN ? value : null;
}

/** How wide the side panel is on `tab`: the width the user set, the same on every tab. */
export function usePaneWidth(tab: Ref<string>) {
  const chosen = useState<number | null>(KEY, stored);
  return {
    width: computed({
      get: () => chosen.value ?? (tab.value === 'browser' ? BROWSER_WIDTH : OTHER_WIDTH),
      set: (value: number) => {
        chosen.value = value;
        localStorage.setItem(KEY, String(value));
      },
    }),
    /** Back to the usual width of each tab. */
    reset: () => {
      chosen.value = null;
      localStorage.removeItem(KEY);
    },
  };
}
