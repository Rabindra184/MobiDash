/** A key press on the Remote control screen, as far as choosing a device key needs it. */
export interface Press {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

/** Android key codes every device's Node understands or ignores. */
const EVERY_DEVICE: Record<string, number> = { Enter: 66, Backspace: 67 };

/** Android only: an iPhone's input runner has no equivalent for these. */
const ANDROID_ONLY: Record<string, number> = {
  PageUp: 92,
  PageDown: 93,
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
  Tab: 61,
  Escape: 111,
  Delete: 112,
  Home: 122,
  End: 123,
};

/**
 * The Android key code to send for a key press, or null when the browser keeps the key.
 * Shift+Tab is never taken: it is how a keyboard user leaves the screen.
 */
export function deviceKey(press: Press, android: boolean): number | null {
  if (press.ctrlKey || press.metaKey || press.altKey) return null;
  if (press.key === 'Tab' && press.shiftKey) return null;
  return EVERY_DEVICE[press.key] ?? (android ? (ANDROID_ONLY[press.key] ?? null) : null);
}
