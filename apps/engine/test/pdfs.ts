import { readFileSync } from 'node:fs';

/** A one-page PDF locked with `LOCKED_PASSWORD`, reading "Statement total 4,210.00". */
export const LOCKED_PDF = readFileSync(new URL('./fixtures/locked.pdf', import.meta.url));
export const LOCKED_PASSWORD = 'hdfc1234';

/** Characters per line: PDF.js reads no text past a page's edge, and pages are at most 14,400 wide. */
const LINE = 10_000;

/** A PDF with the given text on each page, in 1-point lines of up to 10,000 characters. */
export function pdfOf(pages: string[]): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${4 + index * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...pages.flatMap((text, index) => {
      const lines = text.match(new RegExp(`.{1,${LINE}}`, 'g')) ?? [];
      const height = 10 + lines.length * 2;
      const shown = lines.map((line) => `(${line}) Tj 0 -2 Td`).join(' ');
      const content = `BT /F1 1 Tf 5 ${height - 5} Td ${shown} ET`;
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 7000 ${height}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`,
        `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      ];
    }),
  ];
  return pdfFile(objects);
}

/** A PDF file of these objects, numbered from 1, the first its catalog. */
function pdfFile(objects: string[]): Buffer {
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

/** A picture on a page: where `matrix` puts it, and its pixels, each `r` (red) or `w` (white). */
export interface Picture {
  matrix: string;
  rows: string[];
  /** Says its pixels are JPEG data, which they aren't, so it doesn't decode. */
  damaged?: boolean;
  /** A stencil painted in this color, `r g b` from 0 to 1, over its whole box. */
  stencil?: string;
  /** A stencil’s pixels along each side. */
  side?: number;
}

/** A PDF of 200 × 100 pages with pictures, as a scanner makes, and maybe a line of text. */
export function scannedPdf(
  pages: { pictures: Picture[]; repeat?: number; text?: string; rotate?: number }[],
): Buffer {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', ''];
  const add = (body: string) => `${objects.push(body)} 0 R`;
  const stream = (entries: string, data: string) =>
    `<< ${entries} /Length ${data.length} >>\nstream\n${data}\nendstream`;
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const kids = pages.map(({ pictures, repeat = 1, text = '', rotate = 0 }) => {
    const images = pictures.map(({ rows, damaged, stencil, side = 8 }) =>
      add(
        stencil
          ? stream(
              `/Type /XObject /Subtype /Image /Width ${side} /Height ${side} /ImageMask true /BitsPerComponent 1`,
              '\0'.repeat((side * side) / 8),
            )
          : stream(
              `/Type /XObject /Subtype /Image /Width ${rows[0]?.length} /Height ${rows.length} /ColorSpace /DeviceRGB /BitsPerComponent 8${damaged ? ' /Filter /DCTDecode' : ''}`,
              rows.join('').replaceAll('r', '\xff\x00\x00').replaceAll('w', '\xff\xff\xff'),
            ),
      ),
    );
    const drawn = pictures
      .map(
        ({ matrix, stencil }, index) => `q ${stencil ?? '0 0 0'} rg ${matrix} cm /I${index} Do Q`,
      )
      .join(' ')
      .concat(' ')
      .repeat(repeat);
    const content = add(stream('', `${drawn} BT /F1 2 Tf 5 5 Td (${text}) Tj ET`));
    const named = images.map((image, index) => `/I${index} ${image}`).join(' ');
    return add(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Rotate ${rotate} /Resources << /Font << /F1 ${font} >> /XObject << ${named} >> >> /Contents ${content} >>`,
    );
  });
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  return pdfFile(objects);
}
