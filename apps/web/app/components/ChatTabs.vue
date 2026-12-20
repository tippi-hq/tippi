<script setup lang="ts">
/** Open chats and project pages as tabs along the top of the main area, with each chat's status. */
const props = defineProps<{ current?: string }>();

const { sessions } = useSessions();
const { find } = useProjects();
const { tabs, close } = useChatTabs();
const { activity } = useChatStatus();

const items = computed(() =>
  tabs.value.map((id) => {
    const projectId = tabProject(id);
    const project = find(projectId);
    const session = projectId ? undefined : sessions.value.find((each) => each.id === id);
    return {
      id,
      project,
      title: projectId ? (project?.name ?? 'Project') : (session?.title ?? 'Chat'),
      archived: Boolean(session?.archivedAt),
      to: tabPath(id),
      selected: id === props.current,
    };
  }),
);
</script>

<template>
  <nav aria-label="Open chats and projects" class="flex min-w-0 flex-1 items-center gap-0.5">
    <div class="flex min-w-0 items-center gap-0.5 overflow-x-auto">
      <div
        v-for="tab in items"
        :key="tab.id"
        class="flex h-6.5 max-w-52.5 min-w-0 shrink-0 items-center gap-1.5 rounded-md ps-2 pe-0.5 text-[12.5px]"
        :class="tab.selected ? 'bg-(--selected) text-(--strong)' : 'text-(--text-2)'"
      >
        <TablerIcon v-if="tab.project" :name="tab.project.icon" class="size-3.5 text-(--icon)" />
        <ChatActivityIcon v-else :activity="activity[tab.id]" />
        <UIcon v-if="tab.archived" name="i-tabler-archive" class="size-3.5 shrink-0 text-(--text-3)" aria-label="Archived" />
        <NuxtLink :to="tab.to" :aria-current="tab.selected ? 'page' : undefined" class="truncate">{{ tab.title }}</NuxtLink>
        <UButton
          icon="i-tabler-x"
          color="neutral"
          variant="ghost"
          square
          :aria-label="`Close ${tab.title}`"
          class="size-5 text-(--text-3)"
          :ui="{ leadingIcon: 'size-3' }"
          @click="close(tab.id, current)"
        />
      </div>
    </div>
    <UButton icon="i-tabler-plus" color="neutral" variant="ghost" square to="/" aria-label="New chat" class="size-6.5" :ui="{ leadingIcon: 'size-3.5' }" />
  </nav>
</template>
