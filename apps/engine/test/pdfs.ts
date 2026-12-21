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
