<script setup lang="ts">
import type { ContextMenuItem } from '@nuxt/ui';
import type { Project } from '@tippi/protocol';

/**
 * A project's menu, as a chat's right-click menu looks. It opens by right-clicking what it wraps,
 * or from a ⋯ button inside through the slot's `open`.
 */
const props = defineProps<{ project: Project; onPage?: boolean; disabled?: boolean }>();
const emit = defineEmits<{ rename: [] }>();

const { archive, unarchive, newChat, dialog } = useProjectActions();
/** Set by items that hand focus on, to a rename box or a dialog, so the closing menu keeps off it. */
let keepFocus = false;

function handOn(action: () => void) {
  keepFocus = true;
  action();
}

const items = computed<ContextMenuItem[][]>(() => {
  const { project } = props;
  const go: ContextMenuItem[] = props.onPage
    ? []
    : [
        { label: 'Open project page', icon: 'i-tabler-layout-dashboard', to: `/projects/${project.id}` },
        { label: 'New chat', icon: 'i-tabler-edit', onSelect: () => newChat(project.id) },
      ];
  const active = project.archivedAt === null;
  const manage: ContextMenuItem[] = [
    // An archived project is read-only, its name too.
    ...(active
      ? [{ label: 'Rename', icon: 'i-tabler-pencil', onSelect: () => handOn(() => emit('rename')) }]
      : []),
    {
      label: 'Duplicate',
      icon: 'i-tabler-copy',
      onSelect: () => handOn(() => (dialog.value = { kind: 'duplicate', project })),
    },
    active
      ? { label: 'Archive', icon: 'i-tabler-archive', onSelect: () => archive(project) }
      : { label: 'Unarchive', icon: 'i-tabler-archive-off', onSelect: () => unarchive(project) },
  ];
  // The default project can be renamed but not deleted.
  if (!project.isDefault) {
    manage.push(
      { type: 'separator' },
      {
        label: 'Delete',
        icon: 'i-tabler-trash',
        color: 'error',
        onSelect: () => handOn(() => (dialog.value = { kind: 'delete', project })),
      },
    );
  }
  return go.length ? [go, manage] : [manage];
});

function onClosed(event: Event) {
  if (!keepFocus) return;
  keepFocus = false;
  event.preventDefault();
}

/** A context menu opens where its event points: under the ⋯ button that was pressed. */
function open(event: MouseEvent) {
  const button = event.currentTarget;
  if (!(button instanceof HTMLElement)) return;
  const { left, bottom } = button.getBoundingClientRect();
  button.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: left, clientY: bottom + 4 }),
  );
}
</script>

<template>
  <UContextMenu :items="items" :disabled="disabled" :content="{ onCloseAutoFocus: onClosed }">
    <slot :open="open" />
  </UContextMenu>
</template>
