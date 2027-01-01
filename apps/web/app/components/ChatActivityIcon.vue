<script setup lang="ts">
import type { ChatActivity } from '@tippi/protocol';

/**
 * A spinner while a chat's agent works, a pulsing amber dot while it waits for the user, and a
 * steady one when it has replies the user hasn't read, grey once it is archived. Renders nothing
 * otherwise, so a title sits flush and shifts only while there is a status; where the icon stands
 * `alone` for the chat, a ring. The spinner is 14px, not the design's 13: centred in 26 and 28px
 * rows it lands on whole pixels, so it turns without wobbling.
 */
defineProps<{ activity?: ChatActivity; unread?: boolean; archived?: boolean; alone?: boolean }>();
</script>

<template>
  <UIcon
    v-if="activity === 'running'"
    name="i-tabler-loader-2"
    class="tp-spin size-3.5 shrink-0 text-(--text) will-change-transform"
    aria-label="Working"
  />
  <span v-else-if="activity === 'waiting' || archived || unread" class="flex size-3.5 shrink-0 items-center justify-center">
    <span
      v-if="activity === 'waiting'"
      class="tp-pulse size-1.5 rounded-full bg-(--warn)"
      role="img"
      aria-label="Waiting for you"
    />
    <span v-else-if="archived" class="size-1.5 rounded-full bg-(--text-3)" role="img" aria-label="Archived" />
    <span v-else class="size-1.5 rounded-full bg-(--warn)" role="img" aria-label="Unread" />
  </span>
  <span v-else-if="alone" class="size-3 shrink-0 rounded-full border-[1.5px] border-(--text-3)" />
</template>
