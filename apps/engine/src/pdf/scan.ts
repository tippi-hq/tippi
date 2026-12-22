import { setImmediate } from 'node:timers/promises';
import type { ExtractedImage } from 'unpdf';
import type { PDFDocumentProxy, PDFPageProxy } from 'unpdf/pdfjs';
import { z } from 'zod';

/** The longest side of a page's picture, in pixels: vision models scale larger ones down. */
const LONGEST_SIDE = 1568;
const JPEG_QUALITY = 75;
/** Fewer characters than this on a page of pictures is a stamp or a footer, not its text. */
const FEW_CHARS = 200;

/** Maps x, y to a·x + c·y + e, b·x + d·y + f, as PDF writes it. */
const Matrix = z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]);
type Matrix = z.infer<typeof Matrix>;

/** The most pixels of pictures drawn for one page, so a small file can't fill the memory. */
export const MAX_PAGE_PIXELS = 80_000_000;
/**
 * The most samples taken to draw one page, a few seconds' work. A picture filling the page takes
 * up to 39 million, and a scan may be split into several, one on top of another.
 */
const MAX_PAGE_SAMPLES = 120_000_000;
/** Pictures covering less of a page than this, such as a logo, aren't its content if it has text. */
const LITTLE_COVERED = 0.05;

/** A page whose content is in its pictures, drawn as a JPEG unless none of them could be read. */
export interface Scan {
  jpeg?: Buffer;
  /** Some of its pictures couldn't be read. */
  partial: boolean;
  /** Its pictures cover less than half of it: anything drawn as shapes isn't in the JPEG. */
  sparse: boolean;
}

/** The page drawn from its pictures, if they hold content that `text` doesn't. */
export async function scanOf(
  doc: PDFDocumentProxy,
  pageNumber: number,
  text: string,
): Promise<Scan | undefined> {
  const chars = text.replace(/\s/g, '').length;
  if (chars >= FEW_CHARS) return undefined;
  const { extractImages, inspectPages } = await import('unpdf');
  const page = await doc.getPage(pageNumber);
  try {
    const { pages } = await inspectPages(doc, { pages: [pageNumber] });
    const { imageCount = 0, imageCoverage = 0 } = pages[0] ?? {};
    if (imageCount === 0 || (chars > 0 && imageCoverage < LITTLE_COVERED)) return undefined;
    const sparse = imageCoverage < 0.5;
    const paints = await paintsOf(page);
    const pixels = new Map(paints.map((paint) => [paint.key, paint.pixels]));
    const total = [...pixels.values()].reduce((sum, each) => sum + each, 0);
    if (total > MAX_PAGE_PIXELS) return { partial: true, sparse };
    const images = await extractImages(doc, pageNumber);
    if (images.length === 0) return { partial: true, sparse };
    const { jpeg, whole } = await drawPage(page, images, paints);
    return { jpeg, partial: !whole || images.length < imageCount, sparse };
  } finally {
    // Decoded pictures are large: they go before the next page is read.
    page.cleanup();
  }
}

/** Draws a page's pictures where the page shows them, upright, on white: all, or as many as it may. */
async function drawPage(
  page: PDFPageProxy,
  images: ExtractedImage[],
  paints: Paint[],
): Promise<{ jpeg: Buffer; whole: boolean }> {
  // Looked up by picture and box, since unpdf gives only the box: a page may paint thousands.
  const byPlace = new Map(paints.map((paint) => [placeKey(paint.key, boxOf(paint.matrix)), paint]));
  const placed = images.map((image) => {
    const { x, y, width, height } = image.bounds;
    const paint = byPlace.get(placeKey(image.key, image.bounds));
    return {
      image,
      matrix: paint?.matrix ?? ([width, 0, 0, height, x, y] satisfies Matrix),
      ink: paint?.ink,
    };
  });
  const full = page.getViewport({ scale: 1 });
  // No sharper than the sharpest picture on the page: more pixels would show nothing more.
  const sharpest = Math.max(...placed.map(({ image, matrix }) => density(image, matrix)));
  const scale = Math.min(sharpest, LONGEST_SIDE / Math.max(full.width, full.height));
  const viewport = page.getViewport({ scale });
  const width = Math.max(1, Math.round(viewport.width));
  const height = Math.max(1, Math.round(viewport.height));
  const data = new Uint8Array(width * height * 4).fill(255);
  const toCanvas = Matrix.parse(viewport.transform);
  let samples = 0;
  for (const { image, matrix, ink } of placed) {
    samples += drawImage({ data, width, height }, image, multiply(toCanvas, matrix), ink);
    if (samples > MAX_PAGE_SAMPLES) break;
    // The engine's other work goes on between pictures.
    await setImmediate();
  }
  const { encode } = await import('jpeg-js');
  const jpeg = encode({ data, width, height }, JPEG_QUALITY).data;
  return { jpeg, whole: samples <= MAX_PAGE_SAMPLES };
}

/** A picture painted on the page. */
interface Paint {
  /** Its PDF.js id. */
  key: string;
  pixels: number;
  matrix: Matrix;
  /** The color a stencil is painted in; other pictures have their own. */
  ink?: Color;
}
type Color = readonly [red: number, green: number, blue: number];

type Box = ExtractedImage['bounds'];

/** Names a picture painted in a box, to a hundredth of a point. */
function placeKey(key: string | null, { x, y, width, height }: Box): string {
  return [key, ...[x, y, width, height].map((each) => Math.round(each * 100))].join(' ');
}

/** The box around the unit square once `matrix` maps it. */
function boxOf([a, b, c, d, e, f]: Matrix): Box {
  const x = Math.min(e, a + e, c + e, a + c + e);
  const y = Math.min(f, b + f, d + f, b + d + f);
  const width = Math.max(e, a + e, c + e, a + c + e) - x;
  const height = Math.max(f, b + f, d + f, b + d + f) - y;
  return { x, y, width, height };
}

/** Every picture the page paints, in order. */
async function paintsOf(page: PDFPageProxy): Promise<Paint[]> {
  const { getResolvedPDFJS } = await import('unpdf');
  const [{ OPS }, { fnArray, argsArray }] = await Promise.all([
    getResolvedPDFJS(),
    page.getOperatorList(),
  ]);
  const paints: Paint[] = [];
  const saved: { matrix: Matrix; ink: Color }[] = [];
  const initial: { matrix: Matrix; ink: Color } = { matrix: [1, 0, 0, 1, 0, 0], ink: [0, 0, 0] };
  let state = initial;
  const transform = (inner: Iterable<unknown>) => {
    state = { ...state, matrix: multiply(state.matrix, Matrix.parse(Array.from(inner))) };
  };
  fnArray.forEach((operation, index) => {
    const args = argsArray[index];
    if (operation === OPS.save) saved.push(state);
    else if (
      operation === OPS.restore ||
      operation === OPS.paintFormXObjectEnd ||
      operation === OPS.endAnnotation
    ) {
      state = saved.pop() ?? state;
    } else if (operation === OPS.transform) transform(args);
    else if (operation === OPS.paintFormXObjectBegin) {
      saved.push(state);
      if (args[0]) transform(args[0]);
    } else if (operation === OPS.beginAnnotation) {
      saved.push(state);
      state = initial;
      transform(args[2]);
      transform(args[3]);
    } else if (operation === OPS.setFillRGBColor) {
      const rgb = Number.parseInt(String(args[0]).slice(1), 16);
      state = { ...state, ink: [(rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255] };
    } else if (operation === OPS.paintImageXObject) {
      const [key, width, height] = args;
      paints.push({ key, pixels: width * height, matrix: state.matrix });
    } else if (operation === OPS.paintImageMaskXObject) {
      const { data: key, width, height } = args[0];
      paints.push({ key, pixels: width * height, ...state });
    }
  });
  return paints;
}

/** An image's pixels for each unit it is drawn across, along its denser side. */
function density({ width, height }: { width: number; height: number }, matrix: Matrix): number {
  const [a, b, c, d] = matrix;
  return Math.max(width / Math.hypot(a, b), height / Math.hypot(c, d));
}

/** Applies `inner` first, then `outer`. */
function multiply(outer: Matrix, inner: Matrix): Matrix {
  const [a, b, c, d, e, f] = outer;
  const [a2, b2, c2, d2, e2, f2] = inner;
  return [
    a * a2 + c * b2,
    b * a2 + d * b2,
    a * c2 + c * d2,
    b * c2 + d * d2,
    a * e2 + c * f2 + e,
    b * e2 + d * f2 + f,
  ];
}

interface Pixels {
  data: Uint8Array;
  width: number;
  height: number;
}

/**
 * Draws RGBA `image` onto `canvas`. `matrix` maps the unit square, which PDF draws images into
 * with their top at y = 1, to canvas pixels. Each pixel averages the image's pixels under it, so
 * thin strokes stay readable. A stencil is drawn in `ink`. Returns how many samples it took.
 */
function drawImage(canvas: Pixels, image: Pixels, matrix: Matrix, ink?: Color): number {
  const [a, b, c, d, e, f] = matrix;
  const area = a * d - b * c;
  if (area === 0) return 0;
  const samples = Math.min(4, Math.max(1, Math.ceil(density(image, matrix))));
  const box = boxOf(matrix);
  const left = Math.max(0, Math.floor(box.x));
  const top = Math.max(0, Math.floor(box.y));
  const right = Math.min(canvas.width, Math.ceil(box.x + box.width));
  const bottom = Math.min(canvas.height, Math.ceil(box.y + box.height));
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      let red = 0;
      let green = 0;
      let blue = 0;
      let alpha = 0;
      for (let sample = 0; sample < samples * samples; sample++) {
        const dx = x + ((sample % samples) + 0.5) / samples - e;
        const dy = y + (Math.floor(sample / samples) + 0.5) / samples - f;
        const column = Math.floor(((d * dx - c * dy) / area) * image.width);
        const row = Math.floor((1 - (a * dy - b * dx) / area) * image.height);
        if (column < 0 || column >= image.width || row < 0 || row >= image.height) continue;
        const from = (row * image.width + column) * 4;
        const weight = image.data[from + 3] ?? 0;
        red += (ink?.[0] ?? image.data[from] ?? 0) * weight;
        green += (ink?.[1] ?? image.data[from + 1] ?? 0) * weight;
        blue += (ink?.[2] ?? image.data[from + 2] ?? 0) * weight;
        alpha += weight;
      }
      const to = (y * canvas.width + x) * 4;
      const total = samples * samples * 255;
      const under = total - alpha;
      canvas.data[to] = (red + (canvas.data[to] ?? 0) * under) / total;
      canvas.data[to + 1] = (green + (canvas.data[to + 1] ?? 0) * under) / total;
      canvas.data[to + 2] = (blue + (canvas.data[to + 2] ?? 0) * under) / total;
    }
  }
  return Math.max(0, right - left) * Math.max(0, bottom - top) * samples * samples;
}
