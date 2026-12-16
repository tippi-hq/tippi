<script setup lang="ts">
/** A radio option drawn as a card: a name, an optional command name, and a status line. */
defineProps<{ group: string; name: string; status: string; checked: boolean; command?: string; disabled?: boolean }>();
defineEmits<{ pick: [] }>();
</script>

<template>
  <label
    class="tp-c flex w-full items-start gap-2.5 rounded-lg border px-3 py-2.5 text-(--text) has-focus-visible:outline-2 has-focus-visible:outline-offset-1 has-focus-visible:outline-(--focus) has-disabled:opacity-60 has-disabled:hover:shadow-none has-disabled:active:scale-100"
    :class="checked ? 'border-(--primary) bg-(--raised)' : 'border-(--border-input)'"
  >
    <input type="radio" :name="group" :checked="checked" :disabled="disabled" class="sr-only" @change="$emit('pick')" />
    <span
      class="mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border"
      :class="checked ? 'border-(--primary)' : 'border-(--border-strong)'"
    >
      <span v-if="checked" class="size-1.5 rounded-full bg-(--primary)" />
    </span>
    <span class="flex min-w-0 flex-col gap-0.5">
      <span class="text-[13px] font-medium text-(--strong)">
        {{ name }}<span v-if="command" class="ms-1.5 font-mono text-[11px] font-normal text-(--text-3)">{{ command }}</span>
      </span>
      <span class="text-[12px] leading-[17px] text-(--text-2)">{{ status }}</span>
    </span>
  </label>
</template>
