// Serializers. CSV per RFC 4180 (quote when needed, double embedded quotes) —
// hand-rolled on purpose: it is 20 lines, and zero dependencies means anyone
// can audit this tool in one sitting.

import { FIELD_ORDER } from './extract.js';

export const CSV_COLUMNS = ['file', 'status', ...FIELD_ORDER, 'mean_confidence', 'pages', 'error'];

function csvCell(value) {
  if (value == null) return '';
  const s = String(value);
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function rowValues(row) {
  return CSV_COLUMNS.map((col) => {
    if (col in row) return row[col];
    return row.fields?.[col] ?? null;
  });
}

export function toCsv(rows) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const row of rows) lines.push(rowValues(row).map(csvCell).join(','));
  return lines.join('\n') + '\n';
}

// json: an array of full rows (including the raw API response, so nothing the
// API said is lost). ndjson: one flat row per line, raw omitted — grep-able.
export function toJson(rows) {
  return JSON.stringify(rows, null, 2) + '\n';
}

export function toNdjson(rows) {
  return rows
    .map((row) => {
      const { raw, ...rest } = row;
      return JSON.stringify(rest);
    })
    .join('\n') + '\n';
}
