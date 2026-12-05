// Words for the Node's `not_ready_reason` codes. Free of browser types, so tested on its own.

const MESSAGES = new Map([
  ['unauthorized', 'Allow USB debugging on the phone'],
  ['offline', "The phone isn't answering. Reconnect the cable"],
  ['no_permissions', 'The Node has no permission to use this USB device'],
  ['recovery', 'Restart the phone normally'],
  ['starting', 'Reading phone details'],
]);

/** What to tell a person about a device that is not ready; null when there is nothing to add. */
export const notReadyMessage = (
  connection: string | null | undefined,
  reason: string | null | undefined,
): string | null => (connection === 'NOT_READY' && reason ? (MESSAGES.get(reason) ?? null) : null);
