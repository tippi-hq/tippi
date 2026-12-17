<script setup lang="ts">
import { TEXT_ZOOM } from '~/composables/usePreferences';

interface PageZoomHandler {
  postMessage(zoom: number): void;
}

/** The Mac app's native zoom (PageZoomBridge in the Swift shell). */
function pageZoom(): PageZoomHandler | undefined {
  const page = window as { webkit?: { messageHandlers?: { pageZoom?: PageZoomHandler } } };
  return page.webkit?.messageHandlers?.pageZoom;
}

// Text size scales the whole window, since every size in the design is set in pixels. The Mac
// app zooms natively; CSS zoom is the fallback in a browser, where popovers land off their anchor.
const { textSize } = usePreferences();
watchEffect(() => {
  const zoom = TEXT_ZOOM[textSize.value];
  const handler = pageZoom();
  if (handler) handler.postMessage(zoom);
  else document.documentElement.style.zoom = String(zoom);
});

// What's typed reaches agents as written: no autocorrect, capitals or spelling marks. Set on
// focus, so every field has it, Nuxt UI's included, before the first keystroke.
document.addEventListener('focusin', (event) => {
  const field = event.target;
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return;
  field.spellcheck = false;
  field.setAttribute('autocorrect', 'off');
  field.setAttribute('autocapitalize', 'off');
});
</script>

<template>
  <UApp>
    <NuxtLayout>
      <NuxtPage />
    </NuxtLayout>
  </UApp>
</template>
