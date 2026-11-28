// Shared by Remote control and the wall view; free of browser types so it is tested on its own.

/**
 * How long to wait before reopening a screen that dropped, after `failures` tries in a row that
 * did not get a picture: 1, 2, 4, 8 and 16 seconds, then every 30. A working stream resets it.
 */
export const reconnectDelayMs = (failures: number): number =>
  Math.min(30_000, 1_000 * 2 ** Math.max(0, Math.min(failures, 5)));
