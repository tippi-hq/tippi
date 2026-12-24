<script setup lang="ts">
import { TEXT_ZOOM } from '~/composables/usePreferences';

interface PageZoomHandler {
  postMessage(zoom: number): void;
}

/** The design's phone text is this much larger than its 13px on a computer. Not to be pinched, like any app. */
const PHONE_SCALE = 15 / 14;

/** The Mac app's native zoom (PageZoomBridge in the Swift shell). */
function pageZoom(): PageZoomHandler | undefined {
  const page = window as { webkit?: { messageHandlers?: { pageZoom?: PageZoomHandler } } };
  return page.webkit?.messageHandlers?.pageZoom;
}

// Text size scales the whole window, since every size in the design is set in pixels. The Mac
// app zooms natively; CSS zoom is the fallback in a browser, where popovers land off their anchor.
// On a phone the page is laid out for a narrower screen instead, and drawn larger.
const { textSize } = usePreferences();
if (onPhone) {
  useHead({
    meta: () => {
      const scale = TEXT_ZOOM[textSize.value] * PHONE_SCALE;
      const content = `initial-scale=${scale}, minimum-scale=${scale}, maximum-scale=${scale}, viewport-fit=cover`;
      return [{ name: 'viewport', content }];
    },
  });
}
/** Changes when a phone's page has to be read again: what it shows may be older than the computer's. */
const reads = ref(0);
const connected = useEngineConnected();
if (onPhone) watch(connected, (isConnected) => isConnected && takeStale() && reads.value++);
const pageKey = ({ path }: { path: string }) => (isChatScreen(path) ? path : `${path} ${reads.value}`);
watchEffect(() => {
  if (onPhone) return;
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
  // Without its corrections a phone's keyboard is hard to write a message on.
  if (onPhone && field instanceof HTMLTextAreaElement) return;
  field.spellcheck = false;
  field.setAttribute('autocorrect', 'off');
  field.setAttribute('autocapitalize', 'off');
});
</script>

<template>
  <UApp>
    <NuxtLayout :name="onPhone ? 'phone' : 'default'">
      <NuxtPage :page-key="onPhone ? pageKey : undefined" />
    </NuxtLayout>
  </UApp>
</template>
