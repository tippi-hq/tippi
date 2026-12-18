<script setup lang="ts">
/** One of a job's small icon buttons: Edit, Pause, Run now, Delete. */
defineProps<{ label: string; icon: string; danger?: boolean; disabled?: boolean }>();
</script>

<template>
  <button
    type="button"
    :aria-label="label"
    :title="label"
    :disabled="disabled"
    class="flex size-5.5 shrink-0 items-center justify-center rounded-[5px] disabled:opacity-40"
    :class="danger ? 'text-(--danger)' : 'text-(--icon)'"
  >
    <UIcon :name="icon" class="size-3.5" />
  </button>
</template>
