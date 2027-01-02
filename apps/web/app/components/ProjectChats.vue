<script setup lang="ts">
import type { Project, Session } from '@tippi/protocol';

/** A project's chats, pinned ones first, then most recently active: the active ones, or those archived. */
const props = defineProps<{ project: Project }>();
const { sessions, loadProject, update } = useSessions();
const { agents } = useAgents();
const { attempt } = useProjectActions();
const route = useRoute();
const now = Date.now();
const showArchived = ref(false);
/** The chat whose name is being edited, and the chats listed then. */
const renaming = ref<{ id: string; shown: string[] }>();
const links = useTemplateRef<{ $el: HTMLAnchorElement }[]>('links');
onMounted(() => attempt('Could not load the chats', () => loadProject(props.project.id)));

const ofProject = computed(() => sessions.value.filter((session) => session.projectId === props.project.id));
const archivedCount = computed(() => ofProject.value.filter((session) => session.archivedAt !== null).length);
const chats = computed(() => {
  const shown = ofProject.value.filter((session) => (session.archivedAt !== null) === showArchived.value);
  return chatsShown(shown, shown.length, renaming.value?.shown);
});
async function endRename(id: string, byKey: boolean) {
  // Another chat's rename may have begun since.
  if (renaming.value?.id === id) renaming.value = undefined;
  await nextTick();
  if (byKey) links.value?.find(({ $el }) => $el.pathname === `/chat/${id}`)?.$el.focus();
}
/** Whether a chat shows as unread. Archived ones don't: the project's dot in the sidebar leaves them out too. */
const isUnread = (chat: Session) => chat.archivedAt === null && showsUnread(chat, route.path);
const agentName = (id: string) => agents.value.find((agent) => agent.id === id)?.name ?? 'Removed agent';
const unarchive = (id: string) => attempt('Could not unarchive the chat', () => update(id, { archived: false }));
</script>

<template>
  <SettingsSection title="Chats" :description="count(ofProject.length - archivedCount, 'chat')">
    <template #action>
      <UFieldGroup size="xs">
        <UButton
          label="Active"
          color="neutral"
          :variant="showArchived ? 'outline' : 'soft'"
          :aria-pressed="!showArchived"
          @click="showArchived = false"
        />
        <UButton
          :label="`Archived (${archivedCount})`"
          color="neutral"
          :variant="showArchived ? 'soft' : 'outline'"
          :aria-pressed="showArchived"
          @click="showArchived = true"
        />
      </UFieldGroup>
    </template>
    <p v-if="chats.length === 0" class="px-3.5 py-3 text-[12.5px] text-(--text-3)">
      {{ showArchived ? 'No archived chats.' : 'No chats in this project yet.' }}
    </p>
    <!-- An archived project is read-only. A phone has the same menu in the chat itself. -->
    <ChatMenu
      v-for="chat in chats"
      :key="chat.id"
      :session="chat"
      :disabled="onPhone || project.archivedAt !== null || renaming?.id === chat.id"
      @rename="renaming = { id: chat.id, shown: chats.map((each) => each.id) }"
    >
    <div class="tp-r flex h-11 items-center gap-3 px-3.5 text-[12.5px] data-[state=open]:bg-(--hover)">
      <ChatNameInput
        v-if="renaming?.id === chat.id"
        :session="chat"
        class="-ms-2 h-7 rounded-md bg-(--input) px-2 text-(--strong) ring ring-inset ring-(--border-input)"
        @done="endRename(chat.id, $event)"
      />
      <NuxtLink v-else ref="links" :to="`/chat/${chat.id}`" class="flex min-w-0 flex-1 items-center gap-2 text-(--strong)">
        <span class="-ms-1 flex size-3.5 shrink-0"><ChatActivityIcon :unread="isUnread(chat)" :archived="showArchived" /></span>
        <span class="truncate" :class="isUnread(chat) ? 'font-semibold' : 'font-medium'">{{ chat.title }}</span>
        <PinnedIcon v-if="chat.pinnedAt" />
      </NuxtLink>
      <span class="truncate text-(--text-2)">{{ agentName(chat.agentId) }}</span>
      <span class="w-16 shrink-0 text-end text-(--text-3)">{{ ago(chat.updatedAt, now) }}</span>
      <UButton
        v-if="showArchived"
        label="Unarchive"
        color="neutral"
        variant="ghost"
        size="xs"
        :disabled="project.archivedAt !== null"
        @click="unarchive(chat.id)"
      />
    </div>
    </ChatMenu>
  </SettingsSection>
</template>
