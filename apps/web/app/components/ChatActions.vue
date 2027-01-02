<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import type { Session } from '@tippi/protocol';

/** What a phone can do with the open chat. On a computer this is in the sidebar and the chat's own bar. */
const props = defineProps<{ session: Session }>();
const emit = defineEmits<{ artifacts: [] }>();
const { update } = useSessions();
const { attempt } = useProjectActions();
const targets = useMoveTargets(() => props.session);
const isRenaming = ref(false);
const isDeleting = ref(false);
const title = ref('');

const change = (what: Parameters<typeof update>[1]) =>
  attempt('That didn’t work', () => update(props.session.id, what));

const items = computed<DropdownMenuItem[][]>(() => [
  [{ label: 'Artifacts', icon: 'i-tabler-file', onSelect: () => emit('artifacts') }],
  ...chatMenu(props.session, targets.value, {
    rename: startRenaming,
    setPinned: (pinned) => change({ pinned }),
    setArchived: (archived) => change({ archived }),
    remove: () => (isDeleting.value = true),
  }),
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
    <template #project-leading="{ item }: { item: DropdownMenuItem }">
      <TablerIcon :name="item.projectIcon" class="size-3.5 text-(--icon)" />
    </template>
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
