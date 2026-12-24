<script setup lang="ts">
import type { NotificationPrompt } from '~/composables/useAppNotifications';

/** Why the system is asking about notifications, then what the user's answer means (APP-1a). */
defineProps<{ state: NotificationPrompt['state']; agentName: string }>();
const platform = platformWords();
const app = useAppNotifications();
</script>

<template>
  <div role="note" class="flex items-center gap-2 rounded-lg border border-(--border) px-3 py-2 text-[12.5px] leading-5 text-(--text-2)">
    <template v-if="state === 'asking'">
      <UIcon name="i-tabler-bell" class="size-3.75 shrink-0 text-(--icon)" />
      <span>tippi lets you know when {{ agentName }} finishes, needs your approval or hits an error. Allow notifications to stay in the loop.</span>
    </template>
    <template v-else-if="state === 'allowed'">
      <UIcon name="i-tabler-check" class="size-3.75 shrink-0 text-(--add)" />
      <span class="flex-1">Notifications are on. You’ll hear from {{ agentName }} when it finishes or needs you.</span>
      <NuxtLink to="/settings/notifications" class="text-[12px] whitespace-nowrap">Settings</NuxtLink>
    </template>
    <template v-else>
      <UIcon name="i-tabler-bell-off" class="size-3.75 shrink-0 text-(--icon)" />
      <span class="flex-1">Notifications are off. {{ agentName }}’s updates will show here{{ onPhone ? '' : ' in the sidebar' }}.</span>
      <UButton :label="onPhone ? 'Open Settings' : `Open ${platform.systemSettings}`" color="neutral" variant="soft" size="xs" @click="app.openSystemSettings()" />
    </template>
  </div>
</template>
