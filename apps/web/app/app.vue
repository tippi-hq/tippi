<script setup lang="ts">
import { TEXT_ZOOM } from '~/composables/usePreferences';

// Text size scales the whole window, since every size in the design is set in pixels.
const { textSize } = usePreferences();
watchEffect(() => {
  document.documentElement.style.zoom = String(TEXT_ZOOM[textSize.value]);
});
</script>

<template>
  <UApp>
    <NuxtLayout>
      <NuxtPage />
    </NuxtLayout>
  </UApp>
</template>
