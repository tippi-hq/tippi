<script setup lang="ts">
/** A file's type as a small square, such as PDF. */
const props = defineProps<{ name: string }>();
const type = computed(() => fileType(props.name));
</script>

<template>
  <span
    aria-hidden="true"
    class="flex size-6 shrink-0 items-center justify-center rounded-md bg-(--btn2) text-[9px] font-semibold tracking-[.02em] text-(--text-2)"
  ><span :class="type.length > 3 && 'scale-75'">{{ type }}</span></span>
</template>
