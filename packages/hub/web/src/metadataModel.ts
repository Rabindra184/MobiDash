// The metadata people keep on a device (ADR-0020): key and value rows to the stored object, with
// the Hub's limits checked first so a refusal names the limit. No React and no network.

export interface MetadataRow {
  key: string;
  value: string;
}

export const METADATA_MAX_KEYS = 32;
export const METADATA_MAX_KEY = 64;
export const METADATA_MAX_VALUE = 256;

/** The metadata from the editor's rows (blank rows ignored), or the first problem. */
export function metadataFromRows(
  rows: MetadataRow[],
): { metadata: Record<string, string> } | { error: string } {
  const metadata: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (!key && !row.value.trim()) continue;
    if (!key) return { error: 'Every value needs a name.' };
    if (key.length > METADATA_MAX_KEY) {
      return { error: `A name is at most ${METADATA_MAX_KEY} characters.` };
    }
    if (row.value.length > METADATA_MAX_VALUE) {
      return { error: `A value is at most ${METADATA_MAX_VALUE} characters.` };
    }
    if (key in metadata) return { error: `The name ${key} is used twice.` };
    metadata[key] = row.value;
  }
  if (Object.keys(metadata).length > METADATA_MAX_KEYS) {
    return { error: `A device keeps at most ${METADATA_MAX_KEYS} values.` };
  }
  return { metadata };
}

/** The editor's rows for stored metadata, sorted by key. */
export function rowsFromMetadata(metadata: Record<string, string>): MetadataRow[] {
  return Object.keys(metadata)
    .sort()
    .map((key) => ({ key, value: metadata[key] }));
}
