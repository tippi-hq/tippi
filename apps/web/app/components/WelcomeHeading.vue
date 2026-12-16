<script setup lang="ts">
/** The top of each first-run step: which step, a title and one line under it. */
defineProps<{ step: string; title: string; lead: string }>();
</script>

<template>
  <div class="flex flex-col items-center gap-2 text-center">
    <slot />
    <span class="text-[12px] text-(--text-3)">{{ step }}</span>
    <h1 class="text-[20px] leading-7 font-semibold tracking-[-0.015em] text-(--strong)">{{ title }}</h1>
    <p class="max-w-100 text-[13.5px] leading-[21px] text-(--text-2)">{{ lead }}</p>
  </div>
</template>
