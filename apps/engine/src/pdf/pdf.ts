import type { PDFDocumentProxy } from 'unpdf/pdfjs';
import { MAX_PAGE_PIXELS, type Scan, scanOf } from './scan.js';

/** What a PDF is, before a model gets it: locked, unreadable, or open with its page count. */
export type PdfFacts =
  { kind: 'locked' } | { kind: 'broken' } | { kind: 'open'; pages: number; encrypted: boolean };

/** An open PDF: its pages are read from it, then it is closed. */
export interface OpenPdf {
  pages: number;
  /** The text of one page, counting from 1. */
  text(page: number): Promise<string>;
  /** The page as a picture, if its content is in pictures rather than in `text`. */
  scan(page: number, text: string): Promise<Scan | undefined>;
  close(): Promise<void>;
}

// Loaded on first use: PDF.js is large, and boot must stay under 1 s.
const unpdf = () => import('unpdf');
/** PDF.js logs errors only: its warnings quote the file's content, which is never logged. */
const QUIET = { verbosity: 0 };

/**
 * Open a PDF, trying no password and then each of `passwords`. Undefined when none opens it.
 * Errors other than a missing or wrong password are thrown: the file isn't a PDF it can read.
 */
export async function openPdf(
  bytes: Uint8Array,
  passwords: readonly string[] = [],
): Promise<OpenPdf | undefined> {
  const { extractText, getDocumentProxy } = await unpdf();
  for (const password of [undefined, ...passwords]) {
    let doc: PDFDocumentProxy;
    try {
      // A copy each time: PDF.js may take over the buffer it is given.
      doc = await getDocumentProxy(new Uint8Array(bytes), {
        ...QUIET,
        maxImageSize: MAX_PAGE_PIXELS,
        // Pictures come as pixels, as unpdf needs them.
        isOffscreenCanvasSupported: false,
        isImageDecoderSupported: false,
        ...(password && { password }),
      });
    } catch (error) {
      if (isPasswordError(error)) continue;
      throw error;
    }
    return {
      pages: doc.numPages,
      text: async (page) =>
        (await extractText(doc, { pages: [page], mergePages: false })).text.join(''),
      scan: (page, text) => scanOf(doc, page, text),
      close: () => doc.loadingTask.destroy(),
    };
  }
  return undefined;
}

/**
 * Whether a PDF opens without a password, and how many pages it has. Never throws: a file PDF.js
 * can't read is `broken`, and is left for read_pdf to say why.
 */
export async function pdfFacts(bytes: Uint8Array): Promise<PdfFacts> {
  const { getDocumentProxy, getMeta } = await unpdf();
  let doc: PDFDocumentProxy;
  try {
    doc = await getDocumentProxy(new Uint8Array(bytes), QUIET);
  } catch (error) {
    return isPasswordError(error) ? { kind: 'locked' } : { kind: 'broken' };
  }
  try {
    const { info } = await getMeta(doc);
    return { kind: 'open', pages: doc.numPages, encrypted: info.EncryptFilterName !== null };
  } catch {
    return { kind: 'broken' };
  } finally {
    await doc.loadingTask.destroy();
  }
}

/** PDF.js says a password is missing or wrong with a `PasswordException`. */
function isPasswordError(error: unknown): boolean {
  return error instanceof Error && error.name === 'PasswordException';
}
