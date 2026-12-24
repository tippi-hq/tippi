<script setup lang="ts">
import type { ChatActivity, Session } from '@tippi/protocol';

/** A phone's first screen: every chat, latest first, or those of one project. */
const ALL = 'all';
const STATUS: Record<ChatActivity, string> = { waiting: 'Waiting on you', running: 'Working' };

const { listed, loadProject } = useSessions();
const { projects, find } = useProjects();
const { activity } = useChatStatus();
const { attempt } = useProjectActions();
const connected = useEngineConnected();
const filter = useState('chats-filter', () => ALL);
const now = useNow();

const filters = computed(() => [
  { label: 'All projects', value: ALL },
  ...projects.value
    .filter((project) => project.archivedAt === null)
    .map((project) => ({ label: project.name, value: project.id })),
]);
const chats = computed(() =>
  listed.value.filter((session) => filter.value === ALL || session.projectId === filter.value),
);
const statusOf = (session: Session) => {
  const doing = activity.value[session.id];
  return doing && STATUS[doing];
};

// The latest chats of all projects leave some of this one's out.
watch(
  filter,
  (id) => id !== ALL && attempt('Could not load the chats', () => loadProject(id)),
  { immediate: true },
);
// The project may have been archived or deleted, here or elsewhere.
watch(filters, (all) => {
  if (projects.value.length && !all.some((each) => each.value === filter.value)) filter.value = ALL;
});
</script>

<template>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col">
    <header class="shrink-0 border-b border-(--border)">
      <div class="flex h-12 items-center gap-1 ps-3.5 pe-2">
        <TippiLogo wordmark class="h-4 text-(--logo)" />
        <span class="flex-1" />
        <UButton
          icon="i-tabler-settings"
          color="neutral"
          variant="ghost"
          square
          to="/settings"
          aria-label="Settings"
          class="size-9 justify-center"
          :ui="{ leadingIcon: 'size-4.5' }"
        />
        <UButton
          icon="i-tabler-edit"
          color="neutral"
          variant="ghost"
          square
          to="/"
          aria-label="New chat"
          class="size-9 justify-center"
          :ui="{ leadingIcon: 'size-4.5 text-(--strong)' }"
        />
      </div>
      <h1 class="px-3.5 text-[22px] leading-7 font-semibold tracking-[-0.02em] text-(--strong)">Chats</h1>
      <div class="flex items-center justify-between gap-3 px-3.5 pt-2 pb-2.5">
        <USelect
          v-model="filter"
          :items="filters"
          color="neutral"
          variant="outline"
          aria-label="Project"
          :ui="{ base: 'h-8 rounded-full bg-(--raised) ps-3', content: 'min-w-48' }"
        />
        <button
          type="button"
          class="flex h-8 items-center gap-1.5 text-[12px] text-(--text-3)"
          :aria-label="connected ? 'Mac, online. Switch or pair' : 'Mac, offline. Switch or pair'"
          @click="openMachines"
        >
          <UIcon :name="connected ? 'i-tabler-device-laptop' : 'i-tabler-cloud-off'" class="size-3.5" />
          {{ connected ? 'Mac' : 'Offline' }}
        </button>
      </div>
    </header>
    <ul class="min-h-0 flex-1 overflow-y-auto pt-1 pb-[env(safe-area-inset-bottom)]" aria-label="Chats">
      <li v-for="session in chats" :key="session.id">
        <NuxtLink :to="`/chat/${session.id}`" class="tp-c flex min-h-14 items-center gap-2 py-1.5 ps-2.5 pe-3.5">
          <span class="flex size-3.5 shrink-0 items-center justify-center">
            <ChatActivityIcon :activity="activity[session.id]" :unread="session.unread" />
          </span>
          <span class="flex min-w-0 flex-1 flex-col">
            <span class="truncate text-[13.5px] leading-5 text-(--strong)" :class="session.unread ? 'font-semibold' : 'font-medium'">
              {{ session.title }}
            </span>
            <span class="truncate text-[12px] leading-[17px] text-(--text-3)">
              <span v-if="statusOf(session)" :class="{ 'text-(--warn)': activity[session.id] === 'waiting' }">{{ statusOf(session) }} · </span>
              {{ find(session.projectId)?.name }}
            </span>
          </span>
          <span class="self-start pt-1 text-[11.5px] text-(--text-3)">{{ age(session.updatedAt, now) }}</span>
        </NuxtLink>
      </li>
      <li v-if="!chats.length" class="px-3.5 py-6 text-center text-[12.5px] text-(--text-3)">No chats yet.</li>
    </ul>
  </div>
</template>
