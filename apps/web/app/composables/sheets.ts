/** Past these a preview is slow and nobody scrolls that far: the file itself has the rest. */
export const MAX_ROWS = 1000;
export const MAX_COLUMNS = 100;

export interface Sheet {
  name: string;
  rows: string[][];
  /** Rows or columns were left out. */
  cut: boolean;
}

/** A spreadsheet's sheets as shown text: no formulas run, and charts aren't read. */
export async function readSheets(data: ArrayBuffer, name: string): Promise<Sheet[]> {
  const { read, utils } = await import('xlsx');
  const separated = /\.(csv|tsv)$/i.exec(name)?.[1]?.toLowerCase();
  const options = { sheetRows: MAX_ROWS + 1 };
  const book = separated
    ? // Text as written: "007" stays "007", and no cell becomes a date.
      read(new TextDecoder().decode(data), {
        ...options,
        type: 'string',
        raw: true,
        FS: separated === 'tsv' ? '\t' : undefined,
      })
    : read(data, options);
  return book.SheetNames.map((sheetName) => {
    const sheet = book.Sheets[sheetName];
    const rows = sheet
      ? utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false, defval: '' })
      : [];
    return {
      name: sheetName,
      rows: rows.slice(0, MAX_ROWS).map((row) => row.slice(0, MAX_COLUMNS).map(String)),
      cut: rows.length > MAX_ROWS || rows.some((row) => row.length > MAX_COLUMNS),
    };
  });
}
