import type { MessagePart, Project, Session } from '@tippi/protocol';

const LAST_KEY = 'tippi.project';

/** The default project first, then the rest oldest first: the order the sidebar shows. */
export function sortProjects(list: readonly Project[]): Project[] {
  return list.toSorted(
    (a, b) => Number(b.isDefault) - Number(a.isDefault) || a.createdAt - b.createdAt,
  );
}

/** Where a new chat starts: the project the user was last in while it is open, else the default. */
export function startingProject(
  projects: readonly Project[],
  lastId: string | undefined,
): Project | undefined {
  const open = projects.filter((project) => project.archivedAt === null);
  return (
    open.find((project) => project.id === lastId) ??
    open.find((project) => project.isDefault) ??
    open[0]
  );
}

/** Each project's chats, most recently active first. */
export function chatsByProject(sessions: readonly Session[]): Map<string, Session[]> {
  const grouped = new Map<string, Session[]>();
  for (const session of sessions)
    grouped.set(session.projectId, [...(grouped.get(session.projectId) ?? []), session]);
  return grouped;
}

/** What a chat shows about projects: one made, the list, changed instructions, or a move. */
export type ProjectPart = Extract<
  MessagePart,
  { type: 'project-created' | 'projects' | 'instructions' | 'chat-moved' }
>;
const PROJECT_PARTS: readonly string[] = [
  'project-created',
  'projects',
  'instructions',
  'chat-moved',
];
export const isProjectPart = (part: MessagePart): part is ProjectPart =>
  PROJECT_PARTS.includes(part.type);

/** A list of picked IDs with `id` switched on or off. */
export const toggled = (ids: readonly string[], id: string, on: boolean) =>
  on ? [...new Set([...ids, id])] : ids.filter((each) => each !== id);

/** "1 job", "3 jobs". */
export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Projects, shared across the app and kept live by `project` events. */
export function useProjects() {
  const projects = useState<Project[]>('projects', () => []);
  const loaded = useState('projects-loaded', () => false);
  const refresh = async () => {
    projects.value = sortProjects(await useTippi().projects.list());
    loaded.value = true;
  };
  const upsert = (project: Project) => {
    projects.value = sortProjects([
      ...projects.value.filter((each) => each.id !== project.id),
      project,
    ]);
  };
  const remove = (id: string) => {
    projects.value = projects.value.filter((project) => project.id !== id);
  };
  const find = (id: string | undefined) => projects.value.find((project) => project.id === id);
  return { projects, loaded, refresh, upsert, remove, find };
}

/** The project the user was last in, kept in this browser: new chats start there. */
export function useLastProject() {
  const last = useState<string | undefined>(
    LAST_KEY,
    () => localStorage.getItem(LAST_KEY) ?? undefined,
  );
  return computed({
    get: () => last.value,
    set: (id: string | undefined) => {
      last.value = id;
      if (id) localStorage.setItem(LAST_KEY, id);
    },
  });
}
