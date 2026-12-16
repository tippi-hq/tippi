<script setup lang="ts">
import type { Agent } from '@tippi/protocol';

/** What an agent is doing now, in a word or two: working, waiting on the user, paused or idle. */
const props = defineProps<{ agent: Agent }>();
const activityOf = useAgentActivity();
const activity = computed(() => activityOf(props.agent.id));
</script>

<template>
  <span v-if="agent.status === 'paused'" class="text-[12px] text-(--warn)">Paused</span>
  <span v-else-if="activity === 'running'" class="flex items-center gap-1.5 text-[12px] text-(--text)">
    <UIcon name="i-tabler-loader-2" class="tp-spin size-3.5 will-change-transform" />
    Working
  </span>
  <span v-else-if="activity === 'waiting'" class="flex items-center gap-1.5 text-[12px] text-(--warn)">
    <span class="tp-pulse size-1.5 rounded-full bg-(--warn)" />
    Waiting on you
  </span>
  <span v-else class="text-[12px] text-(--text-3)">Idle</span>
</template>
