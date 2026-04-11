import { Application }     from 'express';
import { healthRouter }    from './health.router';
import { makeDeviceRouter } from './device.router';
import { makeNodeRouter }   from './node.router';
import { makeSessionRouter } from './session.router';
import { makeBuildRouter }   from './build.router';
import type { NodeRegistry }  from '../node-registry/NodeRegistry';
import type { SessionRouter as SR } from '../session/SessionRouter';
import type { BuildService }  from '../build/BuildService';
import { makeApiKeyMiddleware } from '../auth/apiKeyMiddleware';

export function mountRouters(
  app: Application,
  deps: { nodeRegistry: NodeRegistry; sessionRouter: SR; buildService: BuildService; apiKey?: string | null }
): void {
  const authMiddleware = makeApiKeyMiddleware(deps.apiKey ?? null);

  app.use('/xenon/health',       healthRouter);
  app.use('/xenon/api/devices',  authMiddleware, makeDeviceRouter(deps.nodeRegistry));
  app.use('/xenon/api/nodes',    authMiddleware, makeNodeRouter(deps.nodeRegistry));
  app.use('/xenon/api/session',  authMiddleware, makeSessionRouter(deps.sessionRouter));
  app.use('/xenon/api/builds',   authMiddleware, makeBuildRouter(deps.buildService));
}
