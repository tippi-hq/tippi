import type { Ref } from 'vue';

/** The side panel's narrowest, and what it always leaves the chat beside it. */
export const PANE_MIN = 280;
export const CHAT_MIN = 450;
/** Until the user sets a width, the browser starts wider: it shows pages, the others lists. */
const BROWSER_WIDTH = 560;
const OTHER_WIDTH = 360;

/** `wanted`, kept between the panel's narrowest and what leaves the chat its own in `room`. */
export function fitPaneWidth(wanted: number, room: number): number {
  return Math.round(Math.max(PANE_MIN, Math.min(wanted, room - CHAT_MIN)));
}

/** How wide the side panel is on `tab`: the width the user set, the same on every tab. */
export function usePaneWidth(tab: Ref<string>) {
  const { preferences, remember } = usePreferences();
  return {
    width: computed({
      get: () =>
        preferences.value.paneWidth ?? (tab.value === 'browser' ? BROWSER_WIDTH : OTHER_WIDTH),
      set: (value: number) => remember({ paneWidth: value }),
    }),
    /** Back to the usual width of each tab. */
    reset: () => remember({ paneWidth: null }),
  };
}
