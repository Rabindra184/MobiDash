/**
 * Reads the routes out of a real Hub: boots `createHubServer` and walks its Express router
 * stack, the way `test/auth/route-inventory.spec.ts` does for its 401 check (that file keeps its
 * own copy of the walk; keep the two in step). Used to hold the OpenAPI document to what the
 * Hub actually serves.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import { createHubServer } from '../../src/server';
import type { HubConfig } from '../../src/config';

export interface WalkedRoute {
  /** Upper case. */
  method: string;
  /** Express form, parameters as `:name`, no trailing slash. */
  path: string;
}

/** Builds the Hub on 127.0.0.1 and returns it with the Express app inside it. */
export async function bootHub(
  config: HubConfig,
): Promise<{ server: http.Server; app: any; base: string }> {
  const original = http.createServer;
  let app: any;
  (http as any).createServer = (handler: any) => {
    app = handler;
    return original(handler);
  };
  try {
    const server = await createHubServer(config);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { server, app, base };
  } finally {
    (http as any).createServer = original;
  }
}

/** Mount path of a router layer, from the regexp Express 4 compiled for `app.use(path, ...)`. */
function mountPath(layer: any): string {
  if (layer.keys?.length) throw new Error(`mount with parameters: ${layer.regexp}`);
  const src: string = layer.regexp.source;
  if (src === '^\\/?(?=\\/|$)') return '';
  const m = /^\^(.*)\\\/\?\(\?=\\\/\|\$\)$/.exec(src);
  if (!m) throw new Error(`cannot read mount path from ${src}`);
  const p = m[1].replace(/\\\//g, '/');
  if (/[\\()[\]?*+^$|]/.test(p)) throw new Error(`cannot read mount path from ${src}`);
  return p;
}

function walk(
  stack: any[],
  prefix: string,
  routes: WalkedRoute[],
  mounts: Set<string>,
  covered: string[],
): void {
  for (const layer of stack) {
    if (layer.route) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const p of paths) {
        if (typeof p !== 'string') {
          // Fail rather than skip where it matters: a route this cannot read under a covered
          // prefix is a route nobody checked. Elsewhere (a root router's assets) it is not ours.
          const mayServe = covered.some((c) => {
            if (prefix === c || prefix.startsWith(`${c}/`)) return true;
            if (!c.startsWith(prefix)) return false;
            const rest = c.slice(prefix.length);
            return layer.regexp?.test(rest) === true || layer.regexp?.test(`${rest}/x`) === true;
          });
          if (mayServe) throw new Error(`regexp route under ${prefix || '/'}`);
          continue;
        }
        const full = (prefix + p).replace(/\/+$/, '') || '/';
        for (const method of Object.keys(layer.route.methods)) {
          routes.push({ method: method === '_all' ? 'ALL' : method.toUpperCase(), path: full });
        }
      }
    } else if (layer.handle?.stack) {
      const p = prefix + mountPath(layer);
      mounts.add(p);
      walk(layer.handle.stack, p, routes, mounts, covered);
    }
  }
}

/**
 * Whether a top-level layer can serve a path under `prefix`. A mount is judged by its path; one
 * whose path cannot be read (parameters, a regexp) is tried against the prefix itself, and
 * throws if it matches, so nothing under a prefix is ever left out unread.
 */
function concerns(layer: any, prefix: string): boolean {
  if (layer.route) {
    const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
    if (paths.every((p: unknown) => typeof p === 'string')) {
      return paths.some((p: string) => p === prefix || p.startsWith(`${prefix}/`));
    }
    if (layer.regexp?.test(prefix) || layer.regexp?.test(`${prefix}/x`)) {
      throw new Error(`regexp route under ${prefix}`);
    }
    return false;
  }
  let mount: string;
  try {
    mount = mountPath(layer);
  } catch (err) {
    if (layer.regexp?.test(prefix) || layer.regexp?.test(`${prefix}/x`)) throw err;
    return false;
  }
  return (
    mount === prefix ||
    mount.startsWith(`${prefix}/`) ||
    prefix.startsWith(`${mount}/`) ||
    mount === ''
  );
}

/**
 * Every route of the app whose path starts with one of `prefixes`, and every mount point.
 * Anything mounted where it could serve a path under a prefix must be readable: a mount with
 * parameters or a regexp route there throws rather than being left out of the comparison.
 */
export function walkRoutes(
  app: any,
  prefixes: string[],
): { routes: WalkedRoute[]; mounts: Set<string> } {
  const routes: WalkedRoute[] = [];
  const mounts = new Set<string>();
  const under = (p: string) =>
    prefixes.some((prefix) => p === prefix || p.startsWith(`${prefix}/`));
  // Routers elsewhere may use shapes the walk does not read (the dashboard's static files, say);
  // only what can serve a path under a prefix has to be understood.
  const top = app._router.stack.filter(
    (layer: any) =>
      (layer.route || layer.handle?.stack) && prefixes.some((prefix) => concerns(layer, prefix)),
  );
  walk(top, '', routes, mounts, prefixes);
  return { routes: routes.filter((r) => under(r.path)), mounts };
}
