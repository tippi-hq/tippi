<script setup lang="ts">
/** A role's illustration, drawn as an image so its SVG never runs. */
const props = defineProps<{ svg: string }>();
const src = computed(() => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(props.svg)}`);
</script>

<template>
  <img :src="src" alt="" class="block shrink-0 rounded-full" />
</template>
