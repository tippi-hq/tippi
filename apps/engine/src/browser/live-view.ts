import {
  type BrowserState,
  LiveClientMessage,
  type LiveServerMessage,
  type ServerEvent,
} from '@tippi/protocol';
import type { Page } from 'patchright-core';
import { log } from '../log.js';
import type { Browsers, FrameSize } from './browsers.js';

export interface LiveViewDeps {
  browsers: Pick<Browsers, 'state' | 'current' | 'find' | 'screencast' | 'input'>;
  projectId: string;
  sessionId: string;
  /** The tab to show first, if the chat has it. */
  tabId?: string | null;
  frames?: FrameSize;
  send(message: LiveServerMessage): Promise<void>;
  /** Live events; returns an unsubscribe function. */
  subscribe(listener: (event: ServerEvent) => void): () => void;
}

export interface LiveView {
  /** A message from the app, unparsed. Input reaches a tab only while the user has it. */
  receive(raw: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * One chat's tabs in the project pane: which tabs it has, and frames of the one shown. Frames are
 * pictures for the user, never sent to a model.
 */
export function liveView(deps: LiveViewDeps): LiveView {
  const { browsers, sessionId } = deps;
  let shown: string | null = null;
  let cast: { page: Page; stop: () => Promise<void> } | undefined;
  let closed = false;
  // Casts start and stop one at a time, so a quick switch can't leave two running.
  let queue = Promise.resolve();
  const serial = (work: () => Promise<void>) => {
    queue = queue
      .then(work)
      .catch((error: unknown) => log.warn('browser.live_view_failed', { error: String(error) }));
    return queue;
  };

  const tabsOf = (state: BrowserState) => state.tabs.filter((tab) => tab.sessionId === sessionId);

  /** Show `wanted` if the chat still has it, else its current tab, and cast it. */
  const show = (state: BrowserState, wanted: string | null) =>
    serial(async () => {
      if (closed) return;
      const tabs = tabsOf(state);
      const next =
        tabs.find((tab) => tab.id === wanted)?.id ??
        browsers.current(sessionId)?.id ??
        tabs[0]?.id ??
        null;
      shown = next;
      await deps.send({ type: 'tabs', state: state.state, tabs, shown });
      const tab = next === null ? undefined : browsers.find(next);
      // A restart gives the same tab a new page, which needs its own cast.
      if (cast && cast.page === tab?.page) return;
      await cast?.stop();
      cast = undefined;
      if (!tab || state.state === 'reopening') return;
      const stop = await browsers.screencast(
        tab,
        (frame) => deps.send({ type: 'frame', tabId: tab.id, ...frame }),
        deps.frames,
      );
      cast = { page: tab.page, stop };
    });

  const unsubscribe = deps.subscribe((event) => {
    if (event.type === 'browser' && event.browser.projectId === deps.projectId) {
      void show(event.browser, shown);
    }
  });
  void show(browsers.state(deps.projectId), deps.tabId ?? null);

  return {
    receive: async (raw) => {
      const parsed = LiveClientMessage.safeParse(safeJson(raw));
      if (!parsed.success) return;
      const message = parsed.data;
      const tab = browsers.find(message.tabId);
      if (tab?.sessionId !== sessionId) return;
      if (message.type === 'select') {
        await show(browsers.state(deps.projectId), message.tabId);
        return;
      }
      if (tab.handover) await browsers.input(tab, message.input);
    },
    close: async () => {
      closed = true;
      unsubscribe();
      await serial(async () => {
        await cast?.stop();
        cast = undefined;
      });
    },
  };
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
