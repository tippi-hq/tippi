<script setup lang="ts">
import type { ConnectorStatus } from '@tippi/protocol';

/** A connector's state in a word or two; only states that need the user stand out. */
defineProps<{ status: ConnectorStatus }>();

const LABELS = {
  active: { text: 'Connected', class: 'text-(--text-3)', icon: undefined },
  pending: { text: 'Finish signing in', class: 'text-(--warn)', icon: 'i-tabler-alert-triangle' },
  failed: { text: 'Sign-in failed', class: 'text-(--danger)', icon: 'i-tabler-alert-circle' },
} as const;
</script>

<template>
  <span class="inline-flex items-center gap-1.5 text-[12px]" :class="LABELS[status].class">
    <UIcon v-if="LABELS[status].icon" :name="LABELS[status].icon" class="size-3.25" />
    {{ LABELS[status].text }}
  </span>
</template>
