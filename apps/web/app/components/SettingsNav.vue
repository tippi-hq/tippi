<script setup lang="ts">
/** The sidebar while Settings is open: back to the app, then each settings screen. */
const { agents } = useAgents();
/** Where "Back to app" goes: the last page outside Settings (set by the layout). */
const returnTo = useState('settings-return', () => '/');

const back = () => navigateTo(returnTo.value);
defineShortcuts({ escape: back });

const before = [
  { label: 'General', icon: 'i-tabler-adjustments-horizontal', to: '/settings' },
  { label: 'Workspace', icon: 'i-tabler-folder', to: '/settings/workspace' },
  { label: 'Projects', icon: 'i-tabler-folders', to: '/settings/projects' },
  { label: 'Memory', icon: 'i-tabler-brain', to: '/settings/memory' },
  { label: 'Agents', icon: 'i-tabler-users', to: '/settings/agents' },
];
const after = [
  { label: 'Notifications', icon: 'i-tabler-bell', to: '/settings/notifications' },
  { label: 'LLM accounts', icon: 'i-tabler-cpu', to: '/settings/models' },
];
</script>

<template>
  <div class="mt-1 flex flex-col gap-px">
    <SidebarLink icon="i-tabler-arrow-left" label="Back to app" @click="back">
      <UKbd value="Esc" />
    </SidebarLink>
  </div>

  <nav aria-labelledby="settings-heading" class="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto">
    <div class="mt-3 flex h-7 shrink-0 items-center px-2">
      <h2 id="settings-heading" class="text-[12px] font-medium text-(--text-3)">Settings</h2>
    </div>
    <SidebarLink v-for="link in before" :key="link.to" :icon="link.icon" :label="link.label" :to="link.to" />
    <NuxtLink
      v-for="agent in agents"
      :key="agent.id"
      :to="`/settings/agents/${agent.id}`"
      class="tp-c flex h-7 shrink-0 items-center gap-2 rounded-md ps-[31px] pe-2 text-[12px] text-(--side) aria-[current=page]:bg-(--selected) aria-[current=page]:text-(--strong)"
    >
      <AgentAvatar :agent="agent" class="size-4.5" />
      <span class="truncate">{{ agent.name }}</span>
    </NuxtLink>
    <SidebarLink v-for="link in after" :key="link.to" :icon="link.icon" :label="link.label" :to="link.to" />
  </nav>
</template>
