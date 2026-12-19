<script setup lang="ts">
import type { Approval } from '@tippi/protocol';

/**
 * Something the agent asks before doing, waiting for the user's answer (SAFE-1, SAFE-2). The
 * answer holds for the rest of the chat, for what the action covers. A one-off question, such as
 * lifting a refusal, is answered for that call only.
 */
const props = defineProps<{ approval: Approval }>();
const emit = defineEmits<{ decide: [decision: 'approve' | 'decline'] }>();

const OUTCOME: Record<Approval['status'], string> = {
  pending: 'Waiting for you',
  approved: 'Allowed in this chat',
  declined: 'Denied in this chat',
  done: 'Allowed in this chat · done',
  expired: 'Expired · not done',
};
/** A one-off question lifts something the user refused earlier in the chat. */
const ONCE_OUTCOME: Record<Approval['status'], string> = {
  pending: 'Waiting for you',
  approved: 'Allowed again',
  declined: 'Still refused',
  done: 'Allowed again',
  expired: 'Expired · not done',
};
const once = computed(() => props.approval.action.once);
const outcome = computed(() => (once.value ? ONCE_OUTCOME : OUTCOME)[props.approval.status]);
const pending = computed(() => props.approval.status === 'pending');
const covers = computed(() => props.approval.action.covers.map((scope) => scope.label).join(', '));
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
      <span v-if="!pending" class="text-[12px] font-normal text-(--text-3)">{{ outcome }}</span>
    </div>
    <pre
      v-if="!once"
      class="max-h-48 overflow-auto rounded-md border border-(--border) bg-(--panel) px-2.5 py-1.5 font-mono text-[12.5px] leading-5 whitespace-pre-wrap text-(--text)"
    >{{ JSON.stringify(approval.action.input, null, 2) }}</pre>
    <div v-if="pending && once" class="flex items-center justify-end gap-1.5">
      <span class="flex-1 truncate text-[12px] text-(--text-3)">You said no to this earlier in this chat.</span>
      <UButton label="Keep refusing" color="neutral" variant="ghost" size="xs" @click="emit('decide', 'decline')" />
      <UButton label="Allow" color="warning" size="xs" @click="emit('decide', 'approve')" />
    </div>
    <div v-else-if="pending" class="flex items-center justify-end gap-1.5">
      <span v-if="covers" class="flex-1 truncate text-[12px] text-(--text-3)">Your answer covers {{ covers }} for the rest of this chat.</span>
      <UButton label="Deny" color="neutral" variant="ghost" size="xs" @click="emit('decide', 'decline')" />
      <UButton label="Always in this chat" color="warning" size="xs" @click="emit('decide', 'approve')" />
    </div>
  </fieldset>
</template>
