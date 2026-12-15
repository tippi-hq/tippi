<script setup lang="ts">
import type { ServerEvent, Task } from '@dotkin/protocol';

const dotkin = useDotkin();
const tasks = ref<Task[]>([]);

const load = async () => {
  tasks.value = await dotkin.tasks.list({ limit: 100 });
};

useEngineEvents((event: ServerEvent) => {
  if (event.type !== 'task') return;
  const index = tasks.value.findIndex((task) => task.id === event.task.id);
  if (index === -1) tasks.value.unshift(event.task);
  else tasks.value[index] = event.task;
});
onMounted(load);
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar title="Tasks" />
    </template>

    <template #body>
      <div class="mx-auto flex w-full max-w-3xl flex-col gap-2">
        <p v-if="tasks.length === 0" class="text-muted">No tasks yet. Each chat message starts one.</p>
        <NuxtLink
          v-for="task in tasks"
          :key="task.id"
          :to="`/tasks/${task.id}`"
          class="flex items-center gap-3 rounded-md px-3 py-2 hover:bg-elevated"
        >
          <TaskStateBadge :task="task" />
          <span class="flex-1 truncate">{{ task.goal }}</span>
          <span class="text-sm text-muted">{{ new Date(task.createdAt).toLocaleString() }}</span>
        </NuxtLink>
      </div>
    </template>
  </UDashboardPanel>
</template>
