import { describe, expect, it } from 'vitest';
import { utils, write } from 'xlsx';
import { highlight } from '../app/composables/highlight';
import { languageOf, previewKind } from '../app/composables/previewKinds';
import { MAX_ROWS, readSheets } from '../app/composables/sheets';

const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

describe('previews', () => {
  it('picks how each type of file previews', () => {
    const names = ['a.PDF', 'a.svg', 'a.md', 'a.ts', 'a.tsv', 'a.docx', 'a.mov', 'a.html', 'a.key'];
    expect(names.map(previewKind)).toEqual([
      'pdf',
      'image',
      'markdown',
      'code',
      'table',
      'word',
      'video',
      'html',
      'quick-look',
    ]);
    expect([previewKind('a.zip'), previewKind('Makefile'), previewKind('a.constructor')]).toEqual([
      'none',
      'none',
      'none',
    ]);
    expect([languageOf('a.py'), languageOf('a.txt')]).toEqual(['python', 'text']);
  });

  it('reads CSV and TSV cells as they are written', async () => {
    const [csv] = await readSheets(bytes('id,note\n007,"a, b"\n1/2,é'), 'a.csv');
    expect(csv?.rows).toEqual([
      ['id', 'note'],
      ['007', 'a, b'],
      ['1/2', 'é'],
    ]);
    const [tsv] = await readSheets(bytes('a,b\tc\n1\t2'), 'a.tsv');
    expect(tsv?.rows).toEqual([
      ['a,b', 'c'],
      ['1', '2'],
    ]);
  });

  it('reads every sheet of a workbook, and says when a long one is cut', async () => {
    const book = utils.book_new();
    utils.book_append_sheet(
      book,
      utils.aoa_to_sheet([
        ['Month', 'Burn'],
        ['October', 12],
      ]),
      'Summary',
    );
    const long = Array.from({ length: MAX_ROWS + 5 }, (_, index) => [index]);
    utils.book_append_sheet(book, utils.aoa_to_sheet(long), 'Long');
    const sheets = await readSheets(write(book, { type: 'array', bookType: 'xlsx' }), 'a.xlsx');
    expect(sheets.map((sheet) => [sheet.name, sheet.rows.length, sheet.cut])).toEqual([
      ['Summary', 2, false],
      ['Long', MAX_ROWS, true],
    ]);
    expect(sheets[0]?.rows[1]).toEqual(['October', '12']);
  });

  it('colours code without changing its text, and leaves plain text alone', async () => {
    const code = 'const a = 1;\n\nreturn "x";';
    const lines = await highlight(code, 'typescript', true);
    expect(lines?.map((line) => line.map((token) => token.content).join('')).join('\n')).toBe(code);
    expect(new Set(lines?.flat().map((token) => token.color)).size).toBeGreaterThan(1);
    expect(await highlight('hello', 'text', false)).toBeUndefined();
  });
});
