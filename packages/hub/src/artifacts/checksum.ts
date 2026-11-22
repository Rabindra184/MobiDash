/** Hex SHA-256 → the base64 form S3 checksum headers use. Kept apart so it loads no AWS SDK. */
export function hexToBase64(hex: string): string {
  return Buffer.from(hex, 'hex').toString('base64');
}
