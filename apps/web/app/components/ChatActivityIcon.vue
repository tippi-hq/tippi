<script setup lang="ts">
import type { ChatActivity } from '~/composables/useChatStatus';

/**
 * A spinner while a chat's agent works, a pulsing amber dot while it waits for the user, and a
 * steady one when it has replies the user hasn't read. Renders nothing otherwise, so a title
 * sits flush and shifts only while there is a status. The spinner is 14px, not the design's 13:
 * centred in 26 and 28px rows it lands on whole pixels, so it turns without wobbling.
 */
defineProps<{ activity?: ChatActivity; unread?: boolean }>();
</script>

<template>
  <UIcon
    v-if="activity === 'running'"
    name="i-tabler-loader-2"
    class="tp-spin size-3.5 shrink-0 text-(--text) will-change-transform"
    aria-label="Working"
  />
  <span v-else-if="activity === 'waiting' || unread" class="flex size-3.5 shrink-0 items-center justify-center">
    <span
      class="size-1.5 rounded-full bg-(--warn)"
      :class="{ 'tp-pulse': activity === 'waiting' }"
      role="img"
      :aria-label="activity === 'waiting' ? 'Waiting for you' : 'Unread'"
    />
  </span>
</template>
