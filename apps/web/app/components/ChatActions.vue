<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import type { Session } from '@tippi/protocol';

/** What a phone can do with the open chat. On a computer this is in the sidebar and the chat's own bar. */
const props = defineProps<{ session: Session }>();
const emit = defineEmits<{ artifacts: [] }>();
const { update } = useSessions();
const { attempt, dialog } = useProjectActions();
const isRenaming = ref(false);
const isDeleting = ref(false);
const title = ref('');

const change = (what: Parameters<typeof update>[1]) =>
  attempt('That didn’t work', () => update(props.session.id, what));

const items = computed<DropdownMenuItem[][]>(() => [
  [{ label: 'Artifacts', icon: 'i-tabler-file', onSelect: () => emit('artifacts') }],
  [
    { label: 'Rename', icon: 'i-tabler-cursor-text', onSelect: startRenaming },
    {
      label: 'Move to a project',
      icon: 'i-tabler-folder-share',
      onSelect: () => (dialog.value = { kind: 'move', session: props.session }),
    },
    props.session.archivedAt
      ? { label: 'Unarchive', icon: 'i-tabler-archive-off', onSelect: () => change({ archived: false }) }
      : { label: 'Archive', icon: 'i-tabler-archive', onSelect: () => change({ archived: true }) },
  ],
  [{ label: 'Delete', icon: 'i-tabler-trash', color: 'error', onSelect: () => (isDeleting.value = true) }],
]);

function startRenaming() {
  title.value = props.session.title;
  isRenaming.value = true;
}

function rename() {
  isRenaming.value = false;
  const next = title.value.trim();
  if (next && next !== props.session.title) change({ title: next });
}
</script>

<template>
  <UDropdownMenu :items="items">
    <UButton
      icon="i-tabler-dots"
      color="neutral"
      variant="ghost"
      square
      aria-label="More"
      class="size-9 justify-center"
      :ui="{ leadingIcon: 'size-4.5' }"
    />
  </UDropdownMenu>
  <UModal v-model:open="isRenaming" title="Rename chat">
    <template #body>
      <form id="rename-chat" @submit.prevent="rename">
        <UInput v-model="title" maxlength="200" aria-label="Chat name" class="w-full" />
      </form>
    </template>
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" @click="isRenaming = false" />
      <UButton label="Rename" type="submit" form="rename-chat" />
    </template>
  </UModal>
  <ChatDeleteModal v-model:open="isDeleting" :session="session" />
</template>
