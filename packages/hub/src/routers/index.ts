import { Application } from 'express';
import { healthRouter } from './health.router';
import { makeDeviceRouter } from './device.router';
import { makeNodeRouter } from './node.router';
import { makeSessionRouter } from './session.router';
import { makeBuildRouter } from './build.router';
import type { NodeRegistry } from '../node-registry/NodeRegistry';
import type { SessionRouter as SR } from '../session/SessionRouter';
import type { BuildService } from '../build/BuildService';

export function mountRouters(
  app: Application,
  deps: { nodeRegistry: NodeRegistry; sessionRouter: SR; buildService: BuildService },
): void {
  // Authentication for /xenon/api is mounted once on the prefix by createHubServer.
  app.use('/xenon/health', healthRouter);
  app.use('/xenon/api/devices', makeDeviceRouter(deps.nodeRegistry));
  app.use('/xenon/api/nodes', makeNodeRouter(deps.nodeRegistry));
  app.use('/xenon/api/session', makeSessionRouter(deps.sessionRouter));
  app.use('/xenon/api/builds', makeBuildRouter(deps.buildService));
}
