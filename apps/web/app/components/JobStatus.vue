<script setup lang="ts">
import { STATUS_LABEL, type StatusWord } from '~/composables/schedules';

/** One word and one mark per status, the same in the card, the chat and the lists. */
const props = defineProps<{ word: StatusWord; label?: string }>();

const LOOK: Record<StatusWord, { icon?: string; dot?: string; color: string }> = {
  active: { dot: 'bg-(--text-2)', color: 'text-(--text-2)' },
  running: { icon: 'i-tabler-loader-2', color: 'text-(--text)' },
  waiting: { dot: 'tp-pulse bg-(--warn)', color: 'text-(--warn)' },
  retrying: { icon: 'i-tabler-loader-2', color: 'text-(--text)' },
  late: { icon: 'i-tabler-clock-exclamation', color: 'text-(--warn)' },
  failed: { icon: 'i-tabler-alert-circle', color: 'text-(--danger)' },
  skipped: { icon: 'i-tabler-player-skip-forward', color: 'text-(--text-3)' },
  stopped: { icon: 'i-tabler-player-stop', color: 'text-(--text-3)' },
  paused: { icon: 'i-tabler-player-pause', color: 'text-(--text-3)' },
  finished: { icon: 'i-tabler-check', color: 'text-(--text-3)' },
  deleted: { icon: 'i-tabler-trash', color: 'text-(--text-3)' },
};
const look = computed(() => LOOK[props.word]);
const spins = computed(() => props.word === 'running' || props.word === 'retrying');
</script>

<template>
  <span class="inline-flex items-center gap-1.5 text-[12px] font-medium whitespace-nowrap" :class="look.color">
    <span v-if="look.dot" class="size-1.5 shrink-0 rounded-full" :class="look.dot" />
    <UIcon v-else-if="look.icon" :name="look.icon" class="size-3.5 shrink-0" :class="{ 'tp-spin': spins }" />
    {{ label ?? STATUS_LABEL[word] }}
  </span>
</template>
