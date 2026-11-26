import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * The Hub's version, from its package.json: one level above `src/` and `dist/` alike. Read once;
 * "unknown" when the file cannot be read (a bundled build), never a reason to fail.
 */
export const HUB_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
})();
