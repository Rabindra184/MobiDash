import type { Request, Response, NextFunction, RequestHandler } from 'express';

export function makeApiKeyMiddleware(apiKey: string | null): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!apiKey) { next(); return; }

    const provided = req.headers['x-xenon-api-key'];
    if (provided === apiKey) { next(); return; }

    res.status(401).json({ error: 'Invalid or missing X-Xenon-Api-Key header' });
  };
}
