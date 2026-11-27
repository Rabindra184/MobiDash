/** Where a command writes: stdout for results, stderr for everything said about them. */
export interface Io {
  out(text: string): void;
  err(text: string): void;
}

/**
 * Text from the Hub (device names, reasons, notes) printed for a person: control characters are
 * dropped, so a name cannot move the cursor, recolour the terminal or fake a line of output.
 */
export function clean(value: unknown): string {
  if (value === null || value === undefined || value === '') return '-';
  return String(value).replace(UNPRINTABLE, ' ');
}

/**
 * C0 and C1 controls, and the marks that reorder text (a name ending `\u202Egpj.exe` reads as
 * `exe.jpg`).
 */
// eslint-disable-next-line no-control-regex
export const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** A plain column-aligned table; an empty one says so instead of printing headers alone. */
export function table(headers: string[], rows: unknown[][], empty: string): string {
  if (rows.length === 0) return `${empty}\n`;
  const cells = rows.map((row) => row.map(clean));
  const widths = headers.map((h, i) => Math.max(h.length, ...cells.map((row) => row[i].length)));
  const line = (row: string[]) =>
    row
      .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i])))
      .join('  ')
      .trimEnd();
  return [line(headers), ...cells.map(line)].join('\n') + '\n';
}

/** `key: value` lines, keys aligned. */
export function fields(pairs: [string, unknown][]): string {
  const width = Math.max(...pairs.map(([k]) => k.length));
  return pairs.map(([k, v]) => `${`${k}:`.padEnd(width + 2)}${clean(v)}`).join('\n') + '\n';
}

export function json(value: unknown): string {
  return JSON.stringify(value, null, 2) + '\n';
}

/** `2h 5m`, `40s`: how long is left of something, for people. */
export function span(ms: number): string {
  if (!(ms > 0)) return '0s';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

export function bytes(n: unknown): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '-';
  if (n < 1024) return `${n} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = n / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}
