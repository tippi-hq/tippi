import { describe, expect, it, vi } from 'vitest';
import { chatMenu, whyNotMovable } from '../app/composables/chatMenu.js';

const actions = () => ({ rename: vi.fn(), move: vi.fn(), setArchived: vi.fn(), remove: vi.fn() });

describe('chat menu', () => {
  it('offers to move a chat, with Delete in a group of its own', () => {
    const groups = chatMenu({ archivedAt: null }, actions());
    expect(groups.map((group) => group.map((item) => item.label))).toEqual([
      ['Rename', 'Move to a project', 'Archive'],
      ['Delete'],
    ]);
  });

  it('offers Unarchive in place of Archive for an archived chat', () => {
    const on = actions();
    const find = (archivedAt: number | null, label: string) =>
      chatMenu({ archivedAt }, on)
        .flat()
        .find((item) => item.label === label);
    expect(find(5, 'Archive')).toBeUndefined();
    find(5, 'Unarchive')?.onSelect?.(new Event('select'));
    expect(on.setArchived).toHaveBeenLastCalledWith(false);
    find(null, 'Archive')?.onSelect?.(new Event('select'));
    expect(on.setArchived).toHaveBeenLastCalledWith(true);
  });
});

describe('moving a chat', () => {
  const open = { name: 'Website', archivedAt: null };

  it('is fine in an open project with nothing running', () => {
    expect(whyNotMovable(open, undefined)).toBeUndefined();
  });

  it('says what it waits for', () => {
    expect(whyNotMovable(open, 'running')).toContain('Wait for the reply to finish');
    expect(whyNotMovable(open, 'waiting')).toContain('waiting for your answer');
  });

  it('names the archived project first, as its chats stay put whatever they do', () => {
    expect(whyNotMovable({ name: 'Website', archivedAt: 5 }, 'running')).toBe(
      'Website is archived. Unarchive it to move this chat.',
    );
  });
});
