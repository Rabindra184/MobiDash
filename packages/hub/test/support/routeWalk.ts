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

function walk(stack: any[], prefix: string, routes: WalkedRoute[], mounts: Set<string>): void {
  for (const layer of stack) {
    if (layer.route) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const p of paths) {
        // Fail rather than skip: a route this cannot read is a route nobody checked.
        if (typeof p !== 'string') throw new Error(`regexp route under ${prefix}`);
        const full = (prefix + p).replace(/\/+$/, '') || '/';
        for (const method of Object.keys(layer.route.methods)) {
          routes.push({ method: method === '_all' ? 'ALL' : method.toUpperCase(), path: full });
        }
      }
    } else if (layer.handle?.stack) {
      const p = prefix + mountPath(layer);
      mounts.add(p);
      walk(layer.handle.stack, p, routes, mounts);
    }
  }
}

/** Every route of the app whose path starts with one of `prefixes`, and every mount point. */
export function walkRoutes(
  app: any,
  prefixes: string[],
): { routes: WalkedRoute[]; mounts: Set<string> } {
  const routes: WalkedRoute[] = [];
  const mounts = new Set<string>();
  // Routers outside the prefixes may use shapes the walk does not read (the dashboard's static
  // files, say); only what is under a prefix has to be understood.
  const top = app._router.stack.filter((layer: any) => {
    if (layer.route || !layer.handle?.stack) return false;
    try {
      const p = mountPath(layer);
      return prefixes.some((prefix) => p.startsWith(prefix) || prefix.startsWith(p));
    } catch {
      return false;
    }
  });
  walk(top, '', routes, mounts);
  return {
    routes: routes.filter((r) => prefixes.some((p) => r.path === p || r.path.startsWith(`${p}/`))),
    mounts,
  };
}
