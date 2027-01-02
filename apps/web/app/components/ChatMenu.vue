<script setup lang="ts">
import type { ContextMenuItem } from '@nuxt/ui';
import type { Session } from '@tippi/protocol';

/** A chat's right-click menu, around its row (TP-279). The row itself edits the name, on `rename`. */
const props = defineProps<{ session: Session; disabled?: boolean }>();
const emit = defineEmits<{ rename: [] }>();

const { update } = useSessions();
const { attempt } = useProjectActions();
const { close: closeTab } = useChatTabs();
const route = useRoute();
const targets = useMoveTargets(() => props.session);
const deleting = ref(false);
/** What the closing menu hands focus to, in place of the row it came from. */
let next: 'rename' | 'dialog' | undefined;

const items = computed(() => {
  const [manage = [], remove = []] = chatMenu(props.session, targets.value, {
    rename: () => {
      next = 'rename';
    },
    setPinned: (pinned) =>
      attempt('That didn’t work', () => update(props.session.id, { pinned })),
    setArchived,
    remove: () => {
      next = 'dialog';
      deleting.value = true;
    },
  });
  return [...manage, { type: 'separator' as const }, ...remove];
});

/** Archived, its tab closes too; when it is the chat in view, its neighbour opens. */
function setArchived(archived: boolean) {
  const { id } = props.session;
  return attempt('That didn’t work', async () => {
    await update(id, { archived });
    if (archived) await closeTab(id, pathTab(route.path));
  });
}

/** The rename box comes only now: the open menu would have taken focus back from it. */
function onClosed(event: Event) {
  if (!next) return;
  event.preventDefault();
  if (next === 'rename') emit('rename');
  next = undefined;
}
</script>

<template>
  <UContextMenu :items="items" :disabled="disabled" :content="{ onCloseAutoFocus: onClosed }">
    <slot />
    <template #project-leading="{ item }: { item: ContextMenuItem }">
      <TablerIcon :name="item.projectIcon" class="size-3.5 text-(--icon)" />
    </template>
  </UContextMenu>
  <ChatDeleteModal v-model:open="deleting" :session="session" />
</template>
