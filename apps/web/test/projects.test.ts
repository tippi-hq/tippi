import type { Project, Session } from '@tippi/protocol';
import { describe, expect, it } from 'vitest';
import { age, ago } from '../app/composables/age.js';
import { lineChanges } from '../app/composables/lineChanges.js';
import { projectTab, tabPath, tabProject } from '../app/composables/useChatTabs.js';
import {
  chatsByProject,
  chatsShown,
  sortProjects,
  startingProject,
  toggled,
  unreadProjects,
} from '../app/composables/useProjects.js';
import { mergeSessions } from '../app/composables/useSessions.js';

const project = (id: string, extra: Partial<Project> = {}): Project => ({
  id,
  name: id,
  icon: 'folder',
  instructions: '',
  models: [],
  isDefault: false,
  archivedAt: null,
  autoArchive: true,
  autoArchiveDays: 30,
  folder: `/tippi/${id}`,
  folders: [],
  agentIds: [],
  connectorIds: [],
  chats: 0,
  jobs: 0,
  activeAt: 0,
  createdAt: 0,
  updatedAt: 0,
  ...extra,
});

describe('projects', () => {
  const general = project('general', { isDefault: true, createdAt: 3 });
  const site = project('site', { createdAt: 1 });
  const old = project('old', { createdAt: 2, archivedAt: 5 });

  it('lists the default project first, then the rest oldest first', () => {
    expect(sortProjects([old, site, general]).map((each) => each.id)).toEqual([
      'general',
      'site',
      'old',
    ]);
  });

  it('starts new chats where the user was last, while that project is open', () => {
    const all = [general, site, old];
    expect(startingProject(all, 'site')?.id).toBe('site');
    expect(startingProject(all, 'old')?.id).toBe('general');
    expect(startingProject(all, undefined)?.id).toBe('general');
    expect(startingProject([site], 'gone')?.id).toBe('site');
  });

  it('groups chats by project, keeping their order', () => {
    const chat = (id: string, projectId: string) => ({ id, projectId }) as Session;
    const grouped = chatsByProject([chat('a', 'site'), chat('b', 'general'), chat('c', 'site')]);
    expect(grouped.get('site')?.map((each) => each.id)).toEqual(['a', 'c']);
    expect(grouped.get('general')?.map((each) => each.id)).toEqual(['b']);
  });

  it('shows a project’s latest chats, and keeps those shown in place while one is renamed', () => {
    const chats = (...ids: string[]) => ids.map((id) => ({ id }) as Session);
    const ids = (shown: Session[]) => shown.map((each) => each.id);
    expect(ids(chatsShown(chats('a', 'b', 'c'), 2))).toEqual(['a', 'b']);
    // c got a message, which would push b out.
    expect(ids(chatsShown(chats('c', 'a', 'b'), 2, ['a', 'b']))).toEqual(['a', 'b']);
    // a was archived elsewhere.
    expect(ids(chatsShown(chats('c', 'b'), 2, ['a', 'b']))).toEqual(['b']);
  });

  it('shows a project as unread while any of its chats is, other than the one open (TP-337)', () => {
    const chat = (id: string, projectId: string, unread: boolean) =>
      ({ id, projectId, unread }) as Session;
    const read = Array.from({ length: 20 }, (_, index) => chat(`read-${index}`, 'site', false));
    const general = chat('g', 'general', false);
    // However far down the project's chats it is.
    const waiting = [...read, chat('s', 'site', true), general];
    expect([...unreadProjects(waiting, '/')]).toEqual(['site']);
    expect([...unreadProjects(waiting, '/chat/s')]).toEqual([]);
    expect([...unreadProjects([...waiting, chat('t', 'site', true)], '/chat/s')]).toEqual(['site']);
    expect([...unreadProjects([...read, general], '/')]).toEqual([]);
    expect([...unreadProjects([], '/')]).toEqual([]);
  });

  it('switches a pick on once, or off', () => {
    expect(toggled(['a'], 'a', true)).toEqual(['a']);
    expect(toggled(['a'], 'b', true)).toEqual(['a', 'b']);
    expect(toggled(['a', 'b'], 'a', false)).toEqual(['b']);
  });

  it('opens a project page as a tab beside chats', () => {
    expect(tabPath(projectTab('site'))).toBe('/projects/site');
    expect(tabPath('chat-1')).toBe('/chat/chat-1');
    expect(tabProject(projectTab('site'))).toBe('site');
    expect(tabProject('chat-1')).toBeUndefined();
  });
});

describe('instructions changes', () => {
  it('counts lines added and removed, ignoring blank lines and order', () => {
    expect(
      lineChanges('# tippi\n\n- pnpm', '# tippi\n- pnpm\n- Releases go out on Thursdays.'),
    ).toEqual({
      added: ['- Releases go out on Thursdays.'],
      removed: [],
    });
    expect(lineChanges('a\nb\nb', 'b\nc')).toEqual({ added: ['c'], removed: ['a', 'b'] });
  });
});

describe('ages', () => {
  it('says how long ago, briefly', () => {
    const now = 10 * 86_400_000;
    expect(age(now - 5_000, now)).toBe('now');
    expect(age(now - 5 * 60_000, now)).toBe('5m');
    expect(ago(now - 3 * 3_600_000, now)).toBe('3h ago');
    expect(ago(now - 2 * 86_400_000, now)).toBe('2d ago');
    expect(ago(now, now)).toBe('now');
  });
});

describe('mergeSessions', () => {
  it('keeps one of each chat, newest copy first, most recently active first', () => {
    const chat = (id: string, updatedAt: number) => ({ id, updatedAt }) as Session;
    const current = [chat('a', 3), chat('b', 2)];
    const merged = mergeSessions(current, [chat('b', 5), chat('old', 1)]);
    expect(merged.map((each) => [each.id, each.updatedAt])).toEqual([
      ['b', 5],
      ['a', 3],
      ['old', 1],
    ]);
  });
});
