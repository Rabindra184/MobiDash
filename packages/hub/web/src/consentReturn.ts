// The browser's side of `rememberConsent` / `pendingConsent` (auth.ts): this tab's sessionStorage,
// or none where storage is off.

import type { ConsentStore } from './auth';

export function tabStore(): ConsentStore | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}
