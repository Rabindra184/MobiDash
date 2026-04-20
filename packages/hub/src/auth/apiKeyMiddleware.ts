import type { Request, Response, NextFunction, RequestHandler } from 'express';

export function makeApiKeyMiddleware(apiKey: string | null): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!apiKey) {
      next();
      return;
    }

    const headerKey = req.headers['x-xenon-api-key'];
    if (headerKey === apiKey) {
      next();
      return;
    }

    // Fallback: ?apiKey=... query param.
    // Necessary for <img src> / MJPEG streaming where custom headers can't
    // be attached. Tradeoff: query-param keys may appear in access logs —
    // downstream reverse proxies should scrub the query string.
    const queryKey = typeof req.query?.apiKey === 'string' ? req.query.apiKey : undefined;
    if (queryKey === apiKey) {
      next();
      return;
    }

    res.status(401).json({ error: 'Invalid or missing X-Xenon-Api-Key header' });
  };
}
