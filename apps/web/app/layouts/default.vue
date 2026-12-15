<script setup lang="ts">
import type { DropdownMenuItem, NavigationMenuItem } from '@nuxt/ui';

const dotkin = useDotkin();
const toast = useToast();
const { agents, refresh: refreshAgents } = useAgents();
const { sessions, refresh: refreshSessions, upsert } = useSessions();
const connected = useEngineConnected();

/** Each agent's chats under its name, most recently active first. */
const chatItems = computed<NavigationMenuItem[][]>(() =>
  agents.value.map((agent) => [
    { label: agent.status === 'paused' ? `${agent.name} (paused)` : agent.name, type: 'label' },
    ...sessions.value
      .filter((session) => session.agentId === agent.id)
      .map((session) => ({
        label: session.title,
        icon: 'i-lucide-message-square',
        to: `/chat/${session.id}`,
      })),
  ]),
);

const newChatItems = computed<DropdownMenuItem[][]>(() => [
  agents.value
    .filter((agent) => agent.status === 'active')
    .map((agent) => ({ label: agent.name, icon: 'i-lucide-bot', onSelect: () => newChat(agent.id) })),
  [{ label: 'Hire an agent', icon: 'i-lucide-user-plus', to: '/hire' }],
]);

const appItems: NavigationMenuItem[] = [
  { label: 'Memory', icon: 'i-lucide-brain', to: '/memory' },
  { label: 'Connectors', icon: 'i-lucide-plug', to: '/connectors' },
  { label: 'Models', icon: 'i-lucide-cpu', to: '/setup' },
];

async function newChat(agentId: string) {
  try {
    const session = await dotkin.sessions.create({ agentId });
    upsert(session);
    await navigateTo(`/chat/${session.id}`);
  } catch (error) {
    toast.add({ title: 'Could not start a chat', description: errorMessage(error), color: 'error' });
  }
}

useEngineEvents((event) => {
  if (event.type === 'session') upsert(event.session);
});
// Events missed while disconnected are read again, never assumed.
watch(connected, (isConnected) => isConnected && refreshSessions());
onMounted(() => Promise.all([refreshAgents(), refreshSessions()]));
</script>

<template>
  <UDashboardGroup>
    <UDashboardSidebar collapsible resizable :ui="{ footer: 'border-t border-default' }">
      <template #header="{ collapsed }">
        <span v-if="!collapsed" class="font-semibold tracking-tight">Dotkin</span>
        <UIcon v-else name="i-lucide-sparkles" class="size-5 text-primary mx-auto" />
      </template>

      <template #default="{ collapsed }">
        <UDropdownMenu :items="newChatItems" :content="{ align: 'start' }">
          <UButton
            :label="collapsed ? undefined : 'New chat'"
            icon="i-lucide-message-square-plus"
            block
            :square="collapsed"
          />
        </UDropdownMenu>
        <UNavigationMenu
          :collapsed="collapsed"
          :items="chatItems"
          orientation="vertical"
          class="overflow-y-auto"
        />
        <UNavigationMenu
          :collapsed="collapsed"
          :items="appItems"
          orientation="vertical"
          class="mt-auto"
        />
      </template>

      <template #footer="{ collapsed }">
        <div class="flex w-full items-center gap-2 text-sm" :class="collapsed ? 'justify-center' : ''">
          <UTooltip :text="connected ? 'Connected to the engine' : 'Reconnecting…'">
            <span
              class="size-2 rounded-full"
              :class="connected ? 'bg-success' : 'bg-warning animate-pulse'"
            />
          </UTooltip>
          <span v-if="!collapsed" class="text-muted">{{ connected ? 'Connected' : 'Reconnecting…' }}</span>
        </div>
      </template>
    </UDashboardSidebar>

    <slot />
  </UDashboardGroup>
</template>
