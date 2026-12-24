<script setup lang="ts">
/** A message that the computer doesn't have yet (APP-2). */
const props = defineProps<{ message: WaitingMessage }>();
defineEmits<{ edit: []; cancel: [] }>();
const connected = useEngineConnected();

const status = computed(() => {
  const { state, problem } = props.message;
  if (state === 'refused') return `Not sent: ${problem}`;
  if (problem) return `Your computer may not have this yet: ${problem}`;
  // Whether it arrived is known only to the computer, so it can't be taken back.
  if (state === 'unsure') return 'Waiting for your computer to confirm';
  return state === 'sending' || connected.value ? 'Sending…' : 'Waiting to send';
});
const isOurs = computed(() => ['waiting', 'refused'].includes(props.message.state));
</script>

<template>
  <div class="flex max-w-[85%] flex-col items-end gap-1 self-end">
    <div
      class="rounded-lg border border-dashed border-(--border-strong) bg-(--raised) px-3 py-2 text-[13px] leading-5 whitespace-pre-wrap text-(--text-2)"
    >
      {{ message.content }}
      <span v-for="file in message.files" :key="file.name" class="mt-1 flex items-center gap-1.5 text-[12px]">
        <UIcon name="i-tabler-paperclip" class="size-3.5 shrink-0" />{{ file.name }}
      </span>
    </div>
    <div class="flex items-center gap-1 text-[11.5px]" :class="message.state === 'refused' ? 'text-(--danger)' : 'text-(--text-3)'">
      <span role="status">{{ status }}</span>
      <template v-if="isOurs">
        <UButton label="Edit" color="neutral" variant="ghost" size="xs" @click="$emit('edit')" />
        <UButton label="Cancel" color="neutral" variant="ghost" size="xs" @click="$emit('cancel')" />
      </template>
      <UButton v-else-if="message.problem" label="Remove" color="neutral" variant="ghost" size="xs" @click="$emit('cancel')" />
    </div>
  </div>
</template>
