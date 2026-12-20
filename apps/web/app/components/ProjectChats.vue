<script setup lang="ts">
import type { Project } from '@tippi/protocol';

/** A project's chats, most recently active first: the active ones, or those archived. */
const props = defineProps<{ project: Project }>();
const { sessions, loadProject, update } = useSessions();
const { agents } = useAgents();
const { attempt } = useProjectActions();
const now = Date.now();
const showArchived = ref(false);
onMounted(() => attempt('Could not load the chats', () => loadProject(props.project.id)));

const ofProject = computed(() => sessions.value.filter((session) => session.projectId === props.project.id));
const archivedCount = computed(() => ofProject.value.filter((session) => session.archivedAt !== null).length);
const chats = computed(() =>
  ofProject.value.filter((session) => (session.archivedAt !== null) === showArchived.value),
);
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
    <div v-for="chat in chats" :key="chat.id" class="tp-r flex h-11 items-center gap-3 px-3.5 text-[12.5px]">
      <NuxtLink :to="`/chat/${chat.id}`" class="min-w-0 flex-1 truncate font-medium text-(--strong)">{{ chat.title }}</NuxtLink>
      <span class="truncate text-(--text-2)">{{ agentName(chat.agentId) }}</span>
      <span class="w-14 shrink-0 text-end text-(--text-3)">{{ ago(chat.updatedAt, now) }}</span>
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
  </SettingsSection>
</template>
