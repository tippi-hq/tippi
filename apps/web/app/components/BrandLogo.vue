<script setup lang="ts">
import { type Brand, logoUrl } from '~/composables/logos';

/** A company's logo, or its first letter on a tile when there is none. */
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
  <img v-else :src="url" alt="" loading="lazy" class="shrink-0 object-contain" @error="failed = true" />
</template>
