<script setup lang="ts">
import type { NavigationMenuItem } from '@nuxt/ui';

const dotkin = useDotkin();
const toast = useToast();
const { agents, refresh } = useAgents();
const connected = useEngineConnected();
const pausedAll = ref(false);

const agentItems = computed<NavigationMenuItem[]>(() =>
  agents.value.map((agent) => ({
    label: agent.name,
    icon: 'i-lucide-bot',
    to: `/agents/${agent.id}`,
    badge: agent.status === 'paused' ? 'paused' : undefined,
  })),
);

const pending = ref(0);
const appItems = computed<NavigationMenuItem[]>(() => [
  {
    label: 'Inbox',
    icon: 'i-lucide-inbox',
    to: '/inbox',
    badge: pending.value > 0 ? String(pending.value) : undefined,
  },
  { label: 'Playbooks', icon: 'i-lucide-book-open-check', to: '/playbooks' },
  { label: 'Tasks', icon: 'i-lucide-list-checks', to: '/tasks' },
  { label: 'Memory', icon: 'i-lucide-brain', to: '/memory' },
  { label: 'Connectors', icon: 'i-lucide-plug', to: '/connectors' },
  { label: 'Models', icon: 'i-lucide-cpu', to: '/setup' },
]);

async function countPending() {
  try {
    pending.value = (await dotkin.inbox.list({ status: 'pending' })).length;
  } catch (error) {
    toast.add({ title: 'Could not read the inbox', description: errorMessage(error), color: 'error' });
  }
}
useEngineEvents((event) => {
  if (event.type === 'inbox') void countPending();
  // The Mac shell shows these natively; in a browser, a toast is the interruption.
  if (event.type === 'notification' && !isInShell()) {
    toast.add({ title: event.title, description: event.body, icon: 'i-lucide-bell' });
  }
});

async function togglePauseAll(paused: boolean) {
  try {
    await (paused ? dotkin.agents.pauseAll() : dotkin.agents.resumeAll());
    pausedAll.value = paused;
  } catch (error) {
    toast.add({ title: 'Could not change that', description: errorMessage(error), color: 'error' });
  }
}

onMounted(async () => {
  await refresh();
  pausedAll.value = (await dotkin.agents.paused()).paused;
  await countPending();
});
</script>

<template>
  <UDashboardGroup>
    <UDashboardSidebar collapsible resizable :ui="{ footer: 'border-t border-default' }">
      <template #header="{ collapsed }">
        <span v-if="!collapsed" class="font-semibold tracking-tight">Dotkin</span>
        <UIcon v-else name="i-lucide-sparkles" class="size-5 text-primary mx-auto" />
      </template>

      <template #default="{ collapsed }">
        <UButton
          :label="collapsed ? undefined : 'Hire an agent'"
          icon="i-lucide-user-plus"
          to="/hire"
          block
          :square="collapsed"
        />
        <UNavigationMenu :collapsed="collapsed" :items="agentItems" orientation="vertical" />
        <UNavigationMenu
          :collapsed="collapsed"
          :items="appItems"
          orientation="vertical"
          class="mt-auto"
        />
      </template>

      <template #footer="{ collapsed }">
        <div v-if="!collapsed" class="flex w-full items-center justify-between gap-2 text-sm">
          <USwitch
            :model-value="pausedAll"
            label="Pause all agents"
            @update:model-value="togglePauseAll"
          />
          <UTooltip :text="connected ? 'Connected to the engine' : 'Reconnecting…'">
            <span
              class="size-2 rounded-full"
              :class="connected ? 'bg-success' : 'bg-warning animate-pulse'"
            />
          </UTooltip>
        </div>
      </template>
    </UDashboardSidebar>

    <slot />
  </UDashboardGroup>
</template>
