import { validateOfficeArchive } from './office-zip.ts';

export interface PreviewCell {
  text: string;
  bold?: boolean;
  color?: string;
  background?: string;
  rowspan?: number;
  colspan?: number;
  skip?: boolean;
}
export interface PreviewSheet {
  name: string;
  rows: PreviewCell[][];
  columns: number;
  totalRows: number;
  truncated: boolean;
}
const MAX_ROWS = 5000,
  MAX_COLUMNS = 200;

export function assetBytes(data: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(data), character => character.charCodeAt(0));
}

/** Text and Markdown beyond these many bytes are cut off in the preview, with a note; the download has all of it. */
export const TEXT_PREVIEW_BYTES = 1024 * 1024;
export const MARKDOWN_PREVIEW_BYTES = 512 * 1024;
/** A file larger than this is not read for a preview at all (decoding it would freeze the tab): it is only offered as a download. */
export const PREVIEW_MAX_BYTES = 50 * 1024 * 1024;

/** A file's size in bytes: what the host says, or what its base64 holds if that is more. */
export function assetSize(asset: { size: number; data: string }): number {
  const padding = asset.data.endsWith('==') ? 2 : asset.data.endsWith('=') ? 1 : 0;
  return Math.max(asset.size, Math.floor((asset.data.length * 3) / 4) - padding);
}

/**
 * The first `limit` bytes of base64 `data` (all of them when it holds fewer), cut back to the start of a UTF-8
 * character so the text still decodes; only that part of the base64 is decoded.
 */
export function textHead(data: string, limit: number): { bytes: Uint8Array<ArrayBuffer>; truncated: boolean } {
  const bytes = assetBytes(data.slice(0, (Math.floor(limit / 3) + 1) * 4));
  if (bytes.length <= limit) return { bytes, truncated: false };
  let cut = limit;
  while (cut > 0 && (bytes[cut]! & 0xc0) === 0x80) cut--;
  return { bytes: bytes.slice(0, cut), truncated: true };
}

/** RFC 4180 quoted cells, escaped quotes and embedded newlines. Formula-looking
 * values stay text; this reader never evaluates spreadsheet expressions. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: a one-pass RFC 4180 state machine; its states read best together
export function parseDelimited(text: string, delimiter = ','): PreviewSheet {
  const rows: PreviewCell[][] = [];
  let row: PreviewCell[] = [],
    cell = '',
    quoted = false,
    totalRows = 0,
    columns = 0,
    rowColumns = 0,
    wide = false;
  const pushCell = () => {
    rowColumns++;
    if (row.length < MAX_COLUMNS) row.push({ text: cell });
    cell = '';
  };
  const pushRow = () => {
    pushCell();
    totalRows++;
    wide ||= rowColumns > MAX_COLUMNS;
    columns = Math.max(columns, row.length);
    if (rows.length < MAX_ROWS) rows.push(row);
    row = [];
    rowColumns = 0;
  };
  text = text.replace(/^\uFEFF/, '');
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        cell += '"';
        index++;
      } else if (character === '"') quoted = false;
      else cell += character;
    } else if (character === '"' && !cell) quoted = true;
    else if (character === delimiter) pushCell();
    else if (character === '\r' || character === '\n') {
      if (character === '\r' && text[index + 1] === '\n') index++;
      pushRow();
    } else cell += character;
  }
  if (cell || row.length || (text && !/[\r\n]$/.test(text))) pushRow();
  return {
    name: delimiter === '\t' ? 'TSV' : 'CSV',
    rows,
    columns,
    totalRows,
    truncated: totalRows > MAX_ROWS || wide,
  };
}

export function columnName(index: number): string {
  let result = '';
  for (let value = index + 1; value; value = Math.floor((value - 1) / 26))
    result = String.fromCharCode(65 + ((value - 1) % 26)) + result;
  return result;
}

const rgb = (value: unknown): string | undefined =>
  typeof value === 'string' && /^(?:[a-f\d]{6}|[a-f\d]{8})$/i.test(value) ? `#${value.slice(-6)}` : undefined;
const coordinate = (value: string) => {
  const match = /^([A-Z]+)([1-9]\d*)$/.exec(value);
  if (!match) return undefined;
  let column = 0;
  for (const character of match[1]!) column = column * 26 + character.charCodeAt(0) - 64;
  return { column, row: Number(match[2]) };
};

type Worksheet = import('exceljs').Worksheet;
type Cell = import('exceljs').Cell;

/** A cell's shown text (a formula's cached result, else the formula), bold, colors, and whether a merge covers it. */
function readCell(cell: Cell): PreviewCell {
  const value = cell.value;
  const formula = value && typeof value === 'object' && 'formula' in value ? `=${value.formula}` : '';
  const text = value instanceof Date ? value.toISOString().replace('T00:00:00.000Z', '') : cell.text || formula;
  const background = cell.fill?.type === 'pattern' ? rgb(cell.fill.fgColor?.argb) : undefined;
  const color = rgb(cell.font?.color?.argb);
  return {
    text,
    ...(cell.font?.bold ? { bold: true } : {}),
    ...(background ? { background } : {}),
    ...(color ? { color } : {}),
    ...(cell.isMerged && cell.master.address !== cell.address ? { skip: true } : {}),
  };
}

/** Each merged range's first cell spans it, cut at the preview's last row and column. */
function spanMerges(rows: PreviewCell[][], merges: readonly string[], rowCount: number, columns: number) {
  for (const range of merges) {
    const [first, last] = range.split(':').map(coordinate);
    if (!first || !last) continue;
    const cell = rows[first.row - 1]?.[first.column - 1];
    if (!cell) continue;
    cell.rowspan = Math.min(rowCount, last.row) - first.row + 1;
    cell.colspan = Math.min(columns, last.column) - first.column + 1;
  }
}

function readSheet(sheet: Worksheet): PreviewSheet {
  const rowCount = Math.min(MAX_ROWS, sheet.rowCount),
    columns = Math.min(MAX_COLUMNS, Math.max(1, sheet.columnCount));
  const rows: PreviewCell[][] = [];
  for (let y = 1; y <= rowCount; y++) {
    const row: PreviewCell[] = [];
    for (let x = 1; x <= columns; x++) row.push(readCell(sheet.getCell(y, x)));
    rows.push(row);
  }
  spanMerges(rows, sheet.model.merges ?? [], rowCount, columns);
  return {
    name: sheet.name,
    rows,
    columns,
    totalRows: sheet.rowCount,
    truncated: sheet.rowCount > MAX_ROWS || sheet.columnCount > MAX_COLUMNS,
  };
}

export async function readWorkbook(bytes: Uint8Array<ArrayBuffer>): Promise<PreviewSheet[]> {
  await validateOfficeArchive(bytes);
  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes.buffer);
  return workbook.worksheets.map(readSheet);
}
