import http from 'http';

/**
 * Serves `app` on 127.0.0.1 and returns the listening server, for `request(server)`: one server
 * per app (cached), all closed after the run. `request(app)` listens on 127.0.0.1 too, through
 * supertestLoopback.ts (which says why), but with a server for each request.
 */
const servers = new WeakMap<object, Promise<http.Server>>();
const open = new Set<http.Server>();

export function listenLocal(app: http.RequestListener | http.Server): Promise<http.Server> {
  const cached = servers.get(app);
  if (cached) return cached;
  const server = app instanceof http.Server ? app : http.createServer(app);
  const listening = new Promise<http.Server>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.unref();
      open.add(server);
      resolve(server);
    });
  });
  servers.set(app, listening);
  return listening;
}

// A root hook: runs once after every suite in the run.
if (typeof after === 'function') {
  after(async () => {
    const closing = [...open].map((s) => {
      const closed = new Promise((resolve) => s.close(resolve));
      s.closeAllConnections();
      return closed;
    });
    open.clear();
    await Promise.all(closing);
  });
}
