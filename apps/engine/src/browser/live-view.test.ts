import type { BrowserState, LiveInput, LiveServerMessage, ServerEvent } from '@tippi/protocol';
import type { Page } from 'patchright-core';
import { describe, expect, it } from 'vitest';
import type { FrameSize, Tab } from './browsers.js';
import { liveView } from './live-view.js';

function tab(id: string, sessionId: string, handedOver = false): Tab {
  return {
    id,
    sessionId,
    // Compared by identity only.
    page: { id } as unknown as Page,
    title: id,
    handover: handedOver ? { approvalId: `approval-${id}`, from: 'https://a.example/' } : null,
    downloads: [],
    cdp: undefined,
  };
}

function setup(tabs: Tab[], phone: { tabId?: string; frames?: FrameSize } = {}) {
  const sent: LiveServerMessage[] = [];
  const inputs: { tabId: string; input: LiveInput }[] = [];
  const casts: string[] = [];
  const sizes: (FrameSize | undefined)[] = [];
  let listener: (event: ServerEvent) => void = () => {};
  const state = (): BrowserState => ({
    projectId: 'project-1',
    state: 'running',
    tabs: tabs.map((each) => ({
      id: each.id,
      sessionId: each.sessionId,
      url: 'https://a.example/',
      title: each.title,
      handoverId: each.handover?.approvalId ?? null,
    })),
  });
  const view = liveView({
    ...phone,
    projectId: 'project-1',
    sessionId: 'chat-1',
    browsers: {
      state,
      current: () => undefined,
      find: (id) => tabs.find((each) => each.id === id),
      screencast: async (cast, onFrame, size) => {
        sizes.push(size);
        casts.push(`start ${cast.id}`);
        await onFrame({ data: 'jpeg', width: 1280, height: 800 });
        return async () => {
          casts.push(`stop ${cast.id}`);
        };
      },
      input: async (target, input) => {
        inputs.push({ tabId: target.id, input });
      },
    },
    send: async (message) => {
      sent.push(message);
    },
    subscribe: (each) => {
      listener = each;
      return () => {
        listener = () => {};
      };
    },
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    view,
    sent,
    inputs,
    casts,
    sizes,
    settle,
    emit: () => listener({ type: 'browser', browser: state() }),
  };
}

const key: LiveInput = {
  type: 'key',
  event: 'down',
  key: 'a',
  code: 'KeyA',
  text: 'a',
  modifiers: 0,
};

describe('liveView', () => {
  it('shows only this chat’s tabs, and frames of the one shown', async () => {
    const { sent, casts, settle } = setup([tab('t1', 'chat-1'), tab('t2', 'chat-2')]);
    await settle();
    expect(sent[0]).toMatchObject({ type: 'tabs', shown: 't1', tabs: [{ id: 't1' }] });
    expect(sent[1]).toEqual({ type: 'frame', tabId: 't1', data: 'jpeg', width: 1280, height: 800 });
    expect(casts).toEqual(['start t1']);
  });

  it('switches tabs within the chat, never to another chat’s', async () => {
    const tabs = [tab('t1', 'chat-1'), tab('t2', 'chat-1'), tab('t3', 'chat-2')];
    const { view, casts, settle } = setup(tabs);
    await settle();
    await view.receive(JSON.stringify({ type: 'select', tabId: 't3' }));
    await view.receive(JSON.stringify({ type: 'select', tabId: 't2' }));
    expect(casts).toEqual(['start t1', 'stop t1', 'start t2']);
    await view.close();
    expect(casts.at(-1)).toBe('stop t2');
  });

  it('starts with the tab and the size of frames a phone asks for', async () => {
    const tabs = [tab('t1', 'chat-1'), tab('t2', 'chat-1'), tab('t3', 'chat-2')];
    const frames = { quality: 50, maxWidth: 1024, maxHeight: 1024 };
    const { casts, sizes, settle } = setup(tabs, { tabId: 't2', frames });
    await settle();
    expect([casts, sizes]).toEqual([['start t2'], [frames]]);
    const other = setup(tabs, { tabId: 't3' });
    await other.settle();
    expect(other.casts).toEqual(['start t1']);
  });

  it('passes input on only to a tab of this chat handed to the user', async () => {
    const tabs = [tab('t1', 'chat-1'), tab('t2', 'chat-1', true), tab('t3', 'chat-2', true)];
    const { view, inputs, settle } = setup(tabs);
    await settle();
    for (const tabId of ['t1', 't2', 't3']) {
      await view.receive(JSON.stringify({ type: 'input', tabId, input: key }));
    }
    await view.receive('not json');
    await view.receive(
      JSON.stringify({ type: 'input', tabId: 't2', input: { type: 'eval', code: 'x' } }),
    );
    expect(inputs).toEqual([{ tabId: 't2', input: key }]);
  });

  it('follows the browser: a tab that closed is no longer shown', async () => {
    const tabs = [tab('t1', 'chat-1'), tab('t2', 'chat-1')];
    const { sent, settle, emit } = setup(tabs);
    await settle();
    tabs.shift();
    emit();
    await settle();
    expect(sent.filter((each) => each.type === 'tabs').at(-1)).toMatchObject({
      shown: 't2',
      tabs: [{ id: 't2' }],
    });
  });
});
