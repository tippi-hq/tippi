<script setup lang="ts">
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';

/** A PDF's pages, each drawn as it scrolls near and again when the panel is resized. */
const props = defineProps<{ data: ArrayBuffer }>();
const emit = defineEmits<{ failed: [error: unknown] }>();

const root = useTemplateRef('root');
const pages = ref<{ number: number; ratio: number }[]>([]);
let task: PDFDocumentLoadingTask | undefined;
let pdf: PDFDocumentProxy | undefined;
let redraw: ReturnType<typeof setTimeout> | undefined;
/** Pages on screen or close to it. */
const near = new Set<HTMLCanvasElement>();
interface Drawing {
  width: number;
  task?: RenderTask;
}
/** Pages being drawn, each at one size at a time. */
const drawings = new Map<HTMLCanvasElement, Drawing>();

/** At least two pixels a point: at one, small text is hard to read, and a move to a sharper display would blur. */
const pixelWidth = (canvas: HTMLCanvasElement) =>
  Math.round(canvas.clientWidth * Math.max(2, devicePixelRatio));

async function draw(canvas: HTMLCanvasElement) {
  const width = pixelWidth(canvas);
  const before = drawings.get(canvas);
  if (!width || (before?.width ?? canvas.width) === width) return;
  before?.task?.cancel();
  const drawing: Drawing = { width };
  drawings.set(canvas, drawing);
  const current = () => drawings.get(canvas) === drawing;
  try {
    const number = Number(canvas.dataset.page);
    const page = await pdf?.getPage(number);
    if (!page || !current()) return;
    const natural = page.getViewport({ scale: 1 });
    // Pages can differ in size: until it is drawn, each is laid out like the first.
    const entry = pages.value[number - 1];
    if (entry) entry.ratio = natural.width / natural.height;
    const viewport = page.getViewport({ scale: width / natural.width });
    // Drawn aside, so the page shows its last drawing until the new one is ready.
    const drawn = document.createElement('canvas');
    drawn.width = width;
    drawn.height = Math.round(viewport.height);
    drawing.task = page.render({ canvas: drawn, viewport });
    await drawing.task.promise;
    canvas.width = drawn.width;
    canvas.height = drawn.height;
    canvas.getContext('2d')?.drawImage(drawn, 0, 0);
  } catch (error) {
    // One that another size replaced was cancelled, which isn't a failure.
    if (current()) emit('failed', error);
  } finally {
    if (current()) drawings.delete(canvas);
  }
}

function drawNear() {
  for (const canvas of near) draw(canvas);
}

const scrolled = new IntersectionObserver(
  (entries) => {
    for (const { isIntersecting, target } of entries) {
      if (!(target instanceof HTMLCanvasElement)) continue;
      if (isIntersecting) near.add(target);
      else near.delete(target);
    }
    drawNear();
  },
  { rootMargin: '600px' },
);
// Once the drag settles: drawing at every width on the way would lag behind it.
const resized = new ResizeObserver(() => {
  clearTimeout(redraw);
  redraw = setTimeout(drawNear, 150);
});

onMounted(async () => {
  try {
    // The legacy build runs in every WebKit the Mac app may have.
    const [{ getDocument, GlobalWorkerOptions }, worker] = await Promise.all([
      import('pdfjs-dist/legacy/build/pdf.mjs'),
      import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
    ]);
    GlobalWorkerOptions.workerSrc = worker.default;
    task = getDocument({
      data: props.data,
      cMapUrl: '/pdfjs/cmaps/',
      wasmUrl: '/pdfjs/wasm/',
    });
    pdf = await task.promise;
    const first = (await pdf.getPage(1)).getViewport({ scale: 1 });
    pages.value = Array.from({ length: pdf.numPages }, (_, index) => ({
      number: index + 1,
      ratio: first.width / first.height,
    }));
    await nextTick();
    if (!root.value) return;
    for (const canvas of root.value.querySelectorAll('canvas')) scrolled.observe(canvas);
    resized.observe(root.value);
  } catch (error) {
    emit('failed', error);
  }
});
onUnmounted(() => {
  clearTimeout(redraw);
  scrolled.disconnect();
  resized.disconnect();
  task?.destroy();
});
</script>

<template>
  <div ref="root" class="flex min-h-full flex-col items-center gap-3 bg-(--app) p-4">
    <canvas
      v-for="page in pages"
      :key="page.number"
      :data-page="page.number"
      role="img"
      :aria-label="`Page ${page.number} of ${pages.length}`"
      class="w-full max-w-200 rounded-xs bg-white shadow-md"
      :style="{ aspectRatio: page.ratio }"
    />
  </div>
</template>
