import type { ContextMenuItem } from '@nuxt/ui';
import type { ChatActivity, Project, Session } from '@tippi/protocol';

interface ChatMenuActions {
  rename: () => void;
  setPinned: (pinned: boolean) => void;
  setArchived: (archived: boolean) => void;
  remove: () => void;
}

/** What every menu of a chat offers, with deleting it in a group of its own. */
export function chatMenu(
  session: Pick<Session, 'archivedAt' | 'pinnedAt'>,
  targets: ContextMenuItem[],
  { rename, setPinned, setArchived, remove }: ChatMenuActions,
): ContextMenuItem[][] {
  const pin = session.pinnedAt
    ? { label: 'Unpin', icon: 'i-tabler-pinned-off', onSelect: () => setPinned(false) }
    : { label: 'Pin', icon: 'i-tabler-pin', onSelect: () => setPinned(true) };
  return [
    [
      // An archived chat can't be pinned.
      ...(session.archivedAt === null ? [pin] : []),
      { label: 'Rename', icon: 'i-tabler-cursor-text', onSelect: rename },
      {
        label: 'Move to',
        icon: 'i-tabler-folder-share',
        children: targets,
        ui: { content: 'w-56' },
      },
      session.archivedAt === null
        ? { label: 'Archive', icon: 'i-tabler-archive', onSelect: () => setArchived(true) }
        : {
            label: 'Unarchive',
            icon: 'i-tabler-archive-off',
            onSelect: () => setArchived(false),
          },
    ],
    [{ label: 'Delete', icon: 'i-tabler-trash', color: 'error', onSelect: remove }],
  ];
}

interface MoveContext {
  projects: readonly Project[];
  activity: ChatActivity | undefined;
  agentName: string | undefined;
  move: (projectId: string) => void;
}

/** The projects a chat can move to, or one line that says why it can't move now. */
export function moveTargets(
  session: Pick<Session, 'projectId' | 'agentId'>,
  { projects, activity, agentName = 'Its agent', move }: MoveContext,
): ContextMenuItem[] {
  const from = projects.find((project) => project.id === session.projectId);
  const why = whyNotMovable(from, activity);
  if (why) return [note(why)];
  const others = projects.filter((project) => project.archivedAt === null && project !== from);
  if (others.length === 0) return [note('There is no other project to move it to.')];
  return others.map((project) => {
    const isOn = project.agentIds.includes(session.agentId);
    return {
      label: project.name,
      slot: 'project',
      projectIcon: project.icon,
      description: isOn ? undefined : `${agentName} is switched off here`,
      disabled: !isOn,
      onSelect: () => move(project.id),
    };
  });
}

/** An item that does nothing, not a label: a screen reader reads only what the keyboard reaches. */
const note = (label: string): ContextMenuItem => ({
  label,
  'aria-disabled': true,
  onSelect: (event) => event.preventDefault(),
  ui: { item: 'cursor-default text-(--text-2)', itemLabel: 'whitespace-normal' },
});

function whyNotMovable(
  from: Project | undefined,
  activity: ChatActivity | undefined,
): string | undefined {
  if (from && from.archivedAt !== null) {
    return `${from.name} is archived. Unarchive it to move this chat.`;
  }
  if (activity === 'waiting') {
    return 'This chat is waiting for your answer. Once its reply is done, you can move it.';
  }
  if (activity === 'running') return 'Wait for the reply to finish, then move the chat.';
  return undefined;
}
