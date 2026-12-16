<script setup lang="ts">
import { type Brand, logoUrl } from '~/composables/logos';

/** A company's logo from logo.dev, or its first letter on a tile when logo.dev has none. */
const props = defineProps<{ brand: Brand; name: string }>();

const colorMode = useColorMode();
const url = computed(() => logoUrl(props.brand, colorMode.value === 'dark' ? 'dark' : 'light'));
const failed = ref(false);
watch(url, () => {
  failed.value = false;
});
</script>

<template>
  <AppMark v-if="failed" :name="name" />
  <img v-else :src="url" alt="" class="shrink-0 object-contain" @error="failed = true" />
</template>
