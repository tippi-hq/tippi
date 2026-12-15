<script setup lang="ts">
import type { Approval } from '@dotkin/protocol';

/** An action the agent wants to take outside Dotkin, waiting for the user's yes (SAFE-2). */
const props = defineProps<{ approval: Approval }>();
const emit = defineEmits<{ decide: [decision: 'approve' | 'decline'] }>();

const STATUS = {
  pending: { label: 'Waiting for you', color: 'warning' },
  approved: { label: 'Approved', color: 'info' },
  declined: { label: 'Declined', color: 'neutral' },
  done: { label: 'Done', color: 'success' },
} as const;
const status = computed(() => STATUS[props.approval.status]);
</script>

<template>
  <UCard :ui="{ body: 'flex flex-col gap-3 sm:p-4' }">
    <div class="flex items-start justify-between gap-3">
      <div class="flex items-center gap-2">
        <UIcon name="i-lucide-shield-check" class="size-5 shrink-0 text-primary" />
        <p class="font-medium">{{ approval.action.label }}</p>
      </div>
      <UBadge :label="status.label" :color="status.color" variant="subtle" />
    </div>
    <UCollapsible>
      <UButton label="Details" color="neutral" variant="link" size="sm" class="p-0" trailing-icon="i-lucide-chevron-down" />
      <template #content>
        <pre class="mt-2 max-h-64 overflow-auto rounded bg-elevated p-3 text-xs">{{ JSON.stringify(approval.action.input, null, 2) }}</pre>
      </template>
    </UCollapsible>
    <div v-if="approval.status === 'pending'" class="flex gap-2">
      <UButton label="Approve" icon="i-lucide-check" @click="emit('decide', 'approve')" />
      <UButton
        label="Decline"
        icon="i-lucide-x"
        color="neutral"
        variant="outline"
        @click="emit('decide', 'decline')"
      />
    </div>
  </UCard>
</template>
