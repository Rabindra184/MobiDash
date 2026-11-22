import { Router, Request, Response } from 'express';
import { createLogger, CONTROL_BASE_PATH } from '@xenon/core';

const log = createLogger('ControlProxy');

interface NodeInfo {
  id: string;
  address: string;
}

export interface NodeRegistry {
  findNodeByDeviceUdid(udid: string): NodeInfo | null;
}

export interface HttpClient {
  get(url: string, config?: any): Promise<{ status: number; data: any }>;
  post(url: string, data?: any, config?: any): Promise<{ status: number; data: any }>;
}

export interface ControlProxyDeps {
  nodeRegistry: NodeRegistry;
  httpClient: HttpClient;
}

export function createControlProxyRouter(deps: ControlProxyDeps): Router {
  const router = Router();
  const { nodeRegistry, httpClient } = deps;

  router.all('/:udid/*', async (req: Request, res: Response) => {
    const { udid } = req.params;
    const node = nodeRegistry.findNodeByDeviceUdid(udid);

    if (!node) {
      log.debug(`No Node found for device ${udid}`);
      return res.status(404).send({ error: `No Node found for device ${udid}` });
    }

    const targetUrl = `${node.address}${CONTROL_BASE_PATH}/${udid}${req.params[0] ? '/' + req.params[0] : ''}`;
    log.debug(`Proxying ${req.method} ${req.path} -> ${targetUrl}`);

    try {
      let response;
      // HEAD is a read: forwarded as a GET (Express drops the body), never as a POST.
      if (req.method === 'GET' || req.method === 'HEAD') {
        response = await httpClient.get(targetUrl, { timeout: 30000 });
      } else {
        response = await httpClient.post(targetUrl, req.body, { timeout: 30000 });
      }
      return res.status(response.status || 200).send(response.data);
    } catch (err: any) {
      const status = err.response?.status || 502;
      const data = err.response?.data || {
        error: `Failed to proxy to Node ${node.id}: ${err.message}`,
      };
      return res.status(status).send(data);
    }
  });

  return router;
}
