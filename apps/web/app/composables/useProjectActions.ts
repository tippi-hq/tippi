import type { Project, Session } from '@tippi/protocol';

/** The project dialog open now, shown by ProjectDialogs in the layout. */
export type ProjectDialog =
  | { kind: 'create' }
  | { kind: 'delete' | 'duplicate' | 'only-project'; project: Project }
  | { kind: 'move'; session: Session };

export const useProjectDialog = () =>
  useState<ProjectDialog | undefined>('project-dialog', () => undefined);

/** What the sidebar, project page and Settings can do to a project, with its toasts. */
export function useProjectActions() {
  const tippi = useTippi();
  const toast = useToast();
  const { projects, upsert } = useProjects();
  const dialog = useProjectDialog();
  const lastProject = useLastProject();

  /** Runs `action`; on failure says so, titled `failure`, and gives undefined. */
  async function attempt<T>(failure: string, action: () => Promise<T>): Promise<T | undefined> {
    try {
      return await action();
    } catch (error) {
      toast.add({ title: failure, description: errorMessage(error), color: 'error' });
      return undefined;
    }
  }

  async function unarchive(project: Project) {
    const opened = await attempt(`Could not unarchive ${project.name}`, () =>
      tippi.projects.unarchive(project.id),
    );
    if (opened) upsert(opened);
  }

  /** Read-only from now on, with Undo. The only open project can't be: a dialog says why. */
  async function archive(project: Project) {
    const others = projects.value.filter(
      (each) => each.archivedAt === null && each.id !== project.id,
    );
    if (others.length === 0) {
      dialog.value = { kind: 'only-project', project };
      return;
    }
    const archived = await attempt(`Could not archive ${project.name}`, () =>
      tippi.projects.archive(project.id),
    );
    if (!archived) return;
    upsert(archived);
    const paused = project.jobs
      ? ` Its ${count(project.jobs, 'job')} ${project.jobs === 1 ? 'is' : 'are'} paused.`
      : '';
    toast.add({
      title: `${project.name} archived.${paused}`,
      actions: [
        { label: 'Undo', color: 'neutral', variant: 'outline', onClick: () => unarchive(archived) },
      ],
    });
  }

  /** Renamed in place; false if the name was refused, e.g. as taken. */
  async function rename(project: Project, name: string): Promise<boolean> {
    const trimmed = name.trim();
    if (!trimmed || trimmed === project.name) return true;
    const renamed = await attempt('Could not rename the project', () =>
      tippi.projects.update(project.id, { name: trimmed }),
    );
    if (renamed) upsert(renamed);
    return renamed !== undefined;
  }

  /** A new chat, in this project. */
  function newChat(projectId: string) {
    lastProject.value = projectId;
    return navigateTo('/');
  }

  return { attempt, archive, unarchive, rename, newChat, dialog };
}
