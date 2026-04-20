import { Router } from 'express';
import type { Router as RouterT } from 'express';
export const healthRouter: RouterT = Router();

healthRouter.get('/', (_req, res) => {
  res.json({ status: 'ok', ts: new Date().toISOString() });
});
