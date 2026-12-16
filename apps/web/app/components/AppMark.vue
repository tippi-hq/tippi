<script setup lang="ts">
/** A first letter on a tile, for an app or agent without a picture. */
defineProps<{ name: string }>();
</script>

<template>
  <span
    aria-hidden="true"
    class="flex shrink-0 items-center justify-center bg-(--btn2) font-semibold text-(--text-2) uppercase"
  >{{ name.trim().charAt(0) }}</span>
</template>
