<script setup lang="ts">
/** Settings on a phone: a list that leads to each screen, and what only the computer can do. */
const offline = useEngineOffline();

const MANAGE = [
  { label: 'General', icon: 'i-tabler-adjustments-horizontal', to: '/settings/general' },
  { label: 'Projects', icon: 'i-tabler-folders', to: '/settings/projects' },
  { label: 'Agents', icon: 'i-tabler-users', to: '/settings/agents' },
  { label: 'Connectors', icon: 'i-tabler-plug-connected', to: '/connectors' },
  { label: 'Memory', icon: 'i-tabler-brain', to: '/settings/memory' },
  { label: 'LLM accounts', icon: 'i-tabler-cpu', to: '/settings/models' },
  { label: 'Workspace', icon: 'i-tabler-folder', to: '/settings/workspace' },
];
const ON_COMPUTER = [
  { label: 'Add a folder', icon: 'i-tabler-folder-plus' },
  { label: 'Browser for agents', icon: 'i-tabler-world' },
  { label: 'Phones and relay', icon: 'i-tabler-device-mobile' },
  { label: 'Updates', icon: 'i-tabler-circle-arrow-up' },
];
</script>

<template>
  <SettingsPage title="Settings" back="/chats">
    <SettingsSection title="Paired">
      <SettingsRow label="Your computer">
        <template #leading><UIcon name="i-tabler-device-laptop" class="size-4 text-(--icon)" /></template>
        <span class="flex items-center gap-1.5 text-[12px] text-(--text-3)">
          <span class="size-1.5 rounded-full" :class="offline ? 'bg-(--dot-off)' : 'bg-(--add)'" />
          {{ offline ? 'Offline' : 'Online' }}
        </span>
      </SettingsRow>
      <button type="button" class="block w-full text-left" @click="openMachines">
        <SettingsRow label="Switch, pair or unpair">
          <template #leading><UIcon name="i-tabler-plus" class="size-4 text-(--icon)" /></template>
          <UIcon name="i-tabler-chevron-right" class="size-4 text-(--text-3)" />
        </SettingsRow>
      </button>
    </SettingsSection>

    <SettingsSection title="Manage">
      <NuxtLink v-for="link in MANAGE" :key="link.to" :to="link.to" class="tp-r block">
        <SettingsRow :label="link.label">
          <template #leading><UIcon :name="link.icon" class="size-4 text-(--icon)" /></template>
          <UIcon name="i-tabler-chevron-right" class="size-4 text-(--text-3)" />
        </SettingsRow>
      </NuxtLink>
    </SettingsSection>

    <SettingsSection title="On your computer only">
      <SettingsRow v-for="each in ON_COMPUTER" :key="each.label" :label="each.label" class="opacity-60">
        <template #leading><UIcon :name="each.icon" class="size-4 text-(--icon)" /></template>
        <span class="flex items-center gap-1.5 text-[12px] text-(--text-3)">
          <UIcon name="i-tabler-device-laptop" class="size-3.5" />Do this on your computer
        </span>
      </SettingsRow>
    </SettingsSection>
  </SettingsPage>
</template>
