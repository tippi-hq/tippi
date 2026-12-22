<script setup lang="ts">
/**
 * A Word file, close to its layout. It is laid out off the page, then shown in a frame where no
 * script runs and no link leads anywhere: the file is an agent's, not ours.
 */
const props = defineProps<{ data: ArrayBuffer; name: string }>();
const emit = defineEmits<{ failed: [error: unknown] }>();
const html = ref('');

/** docx-preview's own backdrop is dark grey with wide margins. */
const BACKDROP = '.docx-wrapper { background: transparent; padding: 16px } body { margin: 0 }';
const BACKDROP_PADDING = 32;

const root = useTemplateRef('root');
/** The widest page with its backdrop, and the panel's width, in pixels. */
const pageWidth = ref(0);
const width = ref(0);
/** Shrinks a page wider than the panel to fit it, as the PDF viewer does. */
const scale = computed(() =>
  pageWidth.value && width.value ? Math.min(1, width.value / pageWidth.value) : 1,
);
const observer = new ResizeObserver(([entry]) => {
  width.value = entry?.contentRect.width ?? 0;
});
onUnmounted(() => observer.disconnect());

onMounted(async () => {
  if (root.value) observer.observe(root.value);
  try {
    const { renderAsync } = await import('docx-preview');
    const page = document.implementation.createHTMLDocument('');
    // Images and fonts go in the markup: the frame can't read this page's blobs.
    await renderAsync(props.data, page.body, page.head, { useBase64URL: true, renderAltChunks: false });
    page.head.append(Object.assign(page.createElement('style'), { textContent: BACKDROP }));
    const points = [...page.querySelectorAll<HTMLElement>('section.docx')].map(
      (section) => Number.parseFloat(section.style.width) || 0,
    );
    const widest = Math.max(0, ...points);
    pageWidth.value = widest && (widest * 96) / 72 + BACKDROP_PADDING;
    html.value = page.documentElement.outerHTML;
  } catch (error) {
    emit('failed', error);
  }
});
</script>

<template>
  <div ref="root" class="size-full overflow-hidden bg-(--app)">
    <iframe
      v-if="html"
      :srcdoc="html"
      sandbox=""
      :title="name"
      class="block origin-top-left border-0"
      :style="{ width: `${100 / scale}%`, height: `${100 / scale}%`, transform: `scale(${scale})` }"
    />
  </div>
</template>
