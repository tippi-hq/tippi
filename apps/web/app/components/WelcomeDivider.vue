<script setup lang="ts">
/** A line across a first-run step with a few words in the middle. */
defineProps<{ label: string }>();
</script>

<template>
  <div class="flex items-center gap-3 text-[12px] text-(--text-3)">
    <span class="h-px flex-1 bg-(--border)" />{{ label }}<span class="h-px flex-1 bg-(--border)" />
  </div>
</template>
