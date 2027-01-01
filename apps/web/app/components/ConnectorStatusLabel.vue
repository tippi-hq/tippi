<script setup lang="ts">
import type { Connector } from '@tippi/protocol';

/** A connector's state in a word or two; only states that need the user stand out. */
const props = defineProps<{ connector: Connector }>();

const LABELS = {
  active: { text: 'Connected', class: 'text-(--text-3)', icon: undefined },
  pending: { text: 'Finish signing in', class: 'text-(--warn)', icon: 'i-tabler-alert-triangle' },
  failed: { text: 'Sign-in failed', class: 'text-(--danger)', icon: 'i-tabler-alert-circle' },
} as const;
const label = computed(() => {
  const { status } = props.connector;
  return needsKey(props.connector) ? { ...LABELS[status], text: 'Token refused' } : LABELS[status];
});
</script>

<template>
  <span class="inline-flex items-center gap-1.5 text-[12px]" :class="label.class">
    <UIcon v-if="label.icon" :name="label.icon" class="size-3.25" />
    {{ label.text }}
  </span>
</template>
