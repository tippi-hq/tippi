import type { Project } from '@tippi/protocol';
import { describe, expect, it, vi } from 'vitest';
import { chatMenu, moveTargets } from '../app/composables/chatMenu.js';

describe('chat menu', () => {
  const actions = () => ({
    rename: vi.fn(),
    setPinned: vi.fn(),
    setArchived: vi.fn(),
    remove: vi.fn(),
  });

  it('lists the projects to move to, with Delete in a group of its own', () => {
    const targets = [{ label: 'Website' }];
    const groups = chatMenu({ archivedAt: null, pinnedAt: null }, targets, actions());
    expect(groups.map((group) => group.map((item) => item.label))).toEqual([
      ['Pin', 'Rename', 'Move to', 'Archive'],
      ['Delete'],
    ]);
    expect(groups[0]?.[2]?.children).toBe(targets);
  });

  it('offers Unarchive in place of Archive for an archived chat', () => {
    const on = actions();
    const find = (archivedAt: number | null, label: string) =>
      chatMenu({ archivedAt, pinnedAt: null }, [], on)
        .flat()
        .find((item) => item.label === label);
    expect(find(5, 'Archive')).toBeUndefined();
    find(5, 'Unarchive')?.onSelect?.(new Event('select'));
    expect(on.setArchived).toHaveBeenLastCalledWith(false);
    find(null, 'Archive')?.onSelect?.(new Event('select'));
    expect(on.setArchived).toHaveBeenLastCalledWith(true);
  });

  it('offers Pin, or Unpin for a pinned chat, and neither for an archived one', () => {
    const on = actions();
    const pins = (archivedAt: number | null, pinnedAt: number | null) =>
      chatMenu({ archivedAt, pinnedAt }, [], on)
        .flat()
        .filter((item) => item.label === 'Pin' || item.label === 'Unpin');
    expect(pins(null, null)).toMatchObject([{ label: 'Pin' }]);
    pins(null, null)[0]?.onSelect?.(new Event('select'));
    expect(on.setPinned).toHaveBeenLastCalledWith(true);
    expect(pins(null, 5)).toMatchObject([{ label: 'Unpin' }]);
    pins(null, 5)[0]?.onSelect?.(new Event('select'));
    expect(on.setPinned).toHaveBeenLastCalledWith(false);
    expect(pins(5, null)).toEqual([]);
  });
});

describe('where a chat can move', () => {
  const project = (id: string, extra: Partial<Project> = {}) =>
    ({ id, name: id, icon: 'folder', archivedAt: null, agentIds: ['maya'], ...extra }) as Project;
  const chat = { projectId: 'Website', agentId: 'maya' };
  const context = { activity: undefined, agentName: 'Maya', move: vi.fn() };
  const website = project('Website');

  it('moves to the project picked, leaving out its own and archived ones', () => {
    const projects = [website, project('Launch'), project('Old', { archivedAt: 5 })];
    const move = vi.fn();
    const targets = moveTargets(chat, { ...context, projects, move });
    expect(targets.map((item) => item.label)).toEqual(['Launch']);
    targets[0]?.onSelect?.(new Event('select'));
    expect(move).toHaveBeenCalledExactlyOnceWith('Launch');
  });

  it('can’t be a project its agent is switched off in, and says so', () => {
    const projects = [website, project('Launch', { agentIds: [] })];
    expect(moveTargets(chat, { ...context, projects })).toMatchObject([
      { label: 'Launch', disabled: true, description: 'Maya is switched off here' },
    ]);
  });

  it('says why when it can’t move, in place of the projects', () => {
    const only = (from: Project, activity?: 'running' | 'waiting') => {
      const targets = moveTargets(chat, {
        ...context,
        activity,
        projects: [from, project('Launch')],
      });
      // Reached by keyboard, so that a screen reader reads it, but picking it does nothing.
      expect(targets).toMatchObject([{ 'aria-disabled': true }]);
      expect(targets[0]).not.toHaveProperty('type');
      expect(targets[0]).not.toHaveProperty('disabled');
      const select = new Event('select', { cancelable: true });
      targets[0]?.onSelect?.(select);
      expect(select.defaultPrevented).toBe(true);
      return targets[0]?.label;
    };
    expect(only(website, 'running')).toContain('Wait for the reply to finish');
    expect(only(website, 'waiting')).toContain('waiting for your answer');
    // Named first, as its chats stay put whatever they do.
    expect(only(project('Website', { archivedAt: 5 }), 'running')).toContain('Website is archived');
    expect(moveTargets(chat, { ...context, projects: [website] })[0]?.label).toContain(
      'no other project',
    );
  });
});
