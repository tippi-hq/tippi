<script setup lang="ts">
import type { Approval } from '@tippi/protocol';

/** An action the agent wants to take outside tippi, waiting for the user's yes (SAFE-1, SAFE-2). */
const props = defineProps<{ approval: Approval }>();
const emit = defineEmits<{ decide: [decision: 'approve' | 'decline'] }>();

const OUTCOME: Record<Approval['status'], string> = {
  pending: 'Waiting for you',
  approved: 'Allowed',
  declined: 'Denied',
  done: 'Allowed · done',
  expired: 'Expired · not done',
};
const pending = computed(() => props.approval.status === 'pending');
</script>

<template>
  <fieldset
    class="flex min-w-0 flex-col gap-2.5 rounded-lg border px-3 py-2.5"
    :class="pending ? 'border-(--warn-border) bg-(--warn-bg)' : 'border-(--border)'"
  >
    <legend class="sr-only">{{ pending ? 'Approval needed' : 'Approval' }}</legend>
    <div class="flex items-center gap-2 text-[13px] font-medium text-(--strong)">
      <UIcon
        :name="pending ? 'i-tabler-alert-triangle' : 'i-tabler-shield-check'"
        class="size-3.75 shrink-0"
        :class="pending ? 'text-(--warn)' : 'text-(--icon)'"
      />
      <span class="flex-1">{{ approval.action.label }}</span>
      <span v-if="!pending" class="text-[12px] font-normal text-(--text-3)">{{ OUTCOME[approval.status] }}</span>
    </div>
    <pre
      class="max-h-48 overflow-auto rounded-md border border-(--border) bg-(--panel) px-2.5 py-1.5 font-mono text-[12.5px] leading-5 whitespace-pre-wrap text-(--text)"
    >{{ JSON.stringify(approval.action.input, null, 2) }}</pre>
    <div v-if="pending" class="flex justify-end gap-1.5">
      <UButton label="Deny" color="neutral" variant="ghost" size="xs" @click="emit('decide', 'decline')" />
      <UButton label="Allow once" color="warning" size="xs" @click="emit('decide', 'approve')" />
    </div>
  </fieldset>
</template>
