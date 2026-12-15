<script setup lang="ts">
import type { Task } from '@dotkin/protocol';

const props = defineProps<{ task: Task }>();

const colors = {
  created: 'neutral',
  running: 'info',
  waiting: 'warning',
  done: 'success',
  failed: 'error',
  expired: 'neutral',
  discarded: 'neutral',
} as const;

const label = computed(() => (props.task.pausedAt ? 'paused' : props.task.state));
const color = computed(() => (props.task.pausedAt ? 'warning' : colors[props.task.state]));
</script>

<template>
  <UBadge :label="label" :color="color" variant="subtle" class="w-20 justify-center" />
</template>
