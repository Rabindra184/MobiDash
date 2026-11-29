import type http from 'http';

const CLAIMED = Symbol('xenon.upgradeClaimed');

/**
 * Marks an upgrade request as taken by a channel. Every upgrade handler calls it synchronously,
 * as soon as the path is its own and before anything async, so `refuseUnclaimedUpgrades` (the
 * last listener) knows the request has an owner.
 */
export function claimUpgrade(req: http.IncomingMessage): void {
  (req as any)[CLAIMED] = true;
}

export function upgradeClaimed(req: http.IncomingMessage): boolean {
  return (req as any)[CLAIMED] === true;
}

/** How long a claimed upgrade may take to answer (its credential check included). */
export const UPGRADE_ANSWER_MS = 10_000;

/**
 * Register after every channel's upgrade listener on `server`. An upgrade no channel claimed is
 * refused with 404 at once; a claimed one that has written nothing (no 101, no refusal) within
 * `answerMs` is destroyed. An upgraded socket has no HTTP timeouts, so neither may hang.
 */
export function refuseUnclaimedUpgrades(server: http.Server, answerMs = UPGRADE_ANSWER_MS): void {
  server.on('upgrade', (req: http.IncomingMessage, socket: any) => {
    if (socket.destroyed) return;
    if (!upgradeClaimed(req)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const timer = setTimeout(() => {
      if (!socket.destroyed && socket.bytesWritten === 0) socket.destroy();
    }, answerMs);
    timer.unref?.();
    socket.once('close', () => clearTimeout(timer));
  });
}
