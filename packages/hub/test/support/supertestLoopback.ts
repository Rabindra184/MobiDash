import request from 'supertest';
import tls from 'tls';
import type http from 'http';

/**
 * Makes `request(app)` and `request(server)` listen on 127.0.0.1. supertest's own listener is on
 * `::`, and macOS can give it a port that another program already holds on 127.0.0.1; supertest
 * then sends the request to 127.0.0.1 and the other program answers it, so some test fails now and
 * then. A listener asked for on 127.0.0.1 is never given such a port.
 *
 * Loaded by the mocha configuration (`require`). It replaces two methods of supertest's `Test`;
 * test/http/supertest-loopback.spec.ts fails if a new supertest stops calling them. Because the
 * request is sent only once the server is up, `.pipe()` needs a server that already is (use
 * listenLocal).
 */
const Test = (request as any).Test.prototype;

// The port is not known until the server is up (listening on a named host is not immediate), so
// the URL holds port 0 until the request is sent.
const PENDING = '://127.0.0.1:0';
const starting = new WeakMap<http.Server, Promise<number>>();
const waiting = new WeakMap<object, Promise<number>>();

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    const listening = () => {
      server.removeListener('error', failed);
      starting.delete(server);
      resolve((server.address() as { port: number }).port);
    };
    const failed = (error: Error) => {
      server.removeListener('listening', listening);
      reject(error);
    };
    server.once('error', failed);
    server.once('listening', listening);
    server.listen(0, '127.0.0.1');
  });
}

Test.serverAddress = function (app: http.Server, path: string): string {
  const protocol = app instanceof tls.Server ? 'https' : 'http';
  let up = starting.get(app);
  if (!up) {
    const address = app.address() as { port: number } | null;
    if (address) return `${protocol}://127.0.0.1:${address.port}${path}`;
    up = listen(app);
    starting.set(app, up);
    // A failure is reported when the request is sent; the next request tries again.
    up.catch(() => starting.delete(app));
    this._server = app; // supertest closes it after the reply
  }
  waiting.set(this, up);
  return `${protocol}${PENDING}${path}`;
};

const end = Test.end;
Test.end = function (fn?: (error: unknown, res?: unknown) => void) {
  const up = waiting.get(this);
  if (!up) return end.call(this, fn);
  waiting.delete(this);
  const fail = (error: unknown) => {
    if (!fn) throw error;
    fn.call(this, error);
  };
  up.then((port) => {
    this.url = this.url.replace(PENDING, `://127.0.0.1:${port}`);
    try {
      end.call(this, fn);
    } catch (error) {
      // Sending can throw (a serializer, for one); the caller is waiting on `fn`.
      fail(error);
    }
  }, fail);
  return this;
};
