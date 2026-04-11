// packages/node/src/control/ControlRouter.ts
import { Router, Request, Response } from 'express';
import { createLogger } from '@xenon/core';
import type { DeviceResolver } from './DeviceResolver';
import type { AndroidStreamService } from '../stream/AndroidStreamService';
import type { IOSStreamService } from '../stream/IOSStreamService';
import type { MjpegProxyCache } from './MjpegProxyCache';

// TODO(P5-Task9): replace with real import
type OmniVisionService = {
  analyzeScreen(driver: any): Promise<any>;
  findByText(driver: any, text: string): Promise<any[]>;
  findByIcon(driver: any, description: string): Promise<any>;
};
// TODO(P5-Task10): replace with real import
type InspectorService = {
  getSnapshot(udid: string): Promise<any>;
};

const log = createLogger('ControlRouter');

export interface ControlRouterDeps {
  resolver: DeviceResolver;
  androidStream: AndroidStreamService;
  iosStream: IOSStreamService;
  proxyCache: MjpegProxyCache;
  blockDevice?: (udid: string, host: string | undefined, sessionId: string) => Promise<void>;
  unblockDevice?: (udid: string, host: string | undefined) => Promise<void>;
  omniVision?: OmniVisionService;
  inspector?: InspectorService;
}

export function createControlRouter(deps: ControlRouterDeps): Router {
  const router = Router();
  const { resolver, androidStream, iosStream, proxyCache } = deps;

  // Helper: resolve device or 404
  async function resolveOrFail(udid: string, res: Response) {
    const result = await resolver.resolve(udid);
    if (!result) {
      res.status(404).send('Device not found');
      return null;
    }
    return result;
  }

  // --- Touch/Input ---

  router.post('/:udid/tap', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { x, y } = req.body;
    if (manager?.tap) {
      try {
        await manager.tap(device.udid, x, y);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or tap not supported');
  });

  router.post('/:udid/swipe', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { x, y, endX, endY, duration = 1000 } = req.body;
    if (manager?.swipe) {
      try {
        await manager.swipe(device.udid, x, y, endX, endY, duration);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or swipe not supported');
  });

  router.post('/:udid/text', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { text } = req.body;
    if (manager?.typeText) {
      try {
        await manager.typeText(device.udid, text);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or typeText not supported');
  });

  router.post('/:udid/keyevent', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { keyCode } = req.body;
    if (manager?.pressKey) {
      try {
        await manager.pressKey(device.udid, keyCode);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or pressKey not supported');
  });

  router.post('/:udid/touchAndHold', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { x, y, duration = 1000 } = req.body;
    if (manager?.touchAndHold) {
      try {
        await manager.touchAndHold(device.udid, x, y, duration);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or touchAndHold not supported');
  });

  // --- Screenshot ---

  router.get('/:udid/screenshot', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;

    // Optimization: use cached stream frame for Android if available
    if (device.platform === 'android') {
      const streamSession = androidStream.getStreamStatus(device.udid);
      if (streamSession?.status === 'running' && streamSession.latestFrame) {
        log.info(`Using cached stream frame for ${device.udid} screenshot`);
        return res.status(200).send({ screenshot: streamSession.latestFrame.toString('base64') });
      }
    }

    if (manager?.getScreenshot) {
      try {
        const base64 = await manager.getScreenshot(device.udid);
        if (base64) {
          return res.status(200).send({ screenshot: base64 });
        }
        return res.status(502).send({ error: 'Screenshot capture returned empty data' });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or screenshot not supported');
  });

  // --- Clipboard ---

  router.get('/:udid/clipboard', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    if (manager?.getClipboard) {
      try {
        const content = await manager.getClipboard(device.udid);
        return res.status(200).send({ content });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or getClipboard not supported');
  });

  router.post('/:udid/clipboard', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { content } = req.body;
    if (manager?.setClipboard) {
      try {
        await manager.setClipboard(device.udid, content);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or setClipboard not supported');
  });

  // --- Lock/Unlock ---

  router.post('/:udid/lock', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    if (manager?.lock) {
      try {
        await manager.lock(device.udid);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or lock not supported');
  });

  router.post('/:udid/unlock', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    if (manager?.unlock) {
      try {
        await manager.unlock(device.udid);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or unlock not supported');
  });

  // --- App Management ---

  router.post('/:udid/install', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { appPath } = req.body;
    if (manager?.installApp) {
      try {
        await manager.installApp(device.udid, appPath);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or installApp not supported');
  });

  router.post('/:udid/uninstall', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { bundleId } = req.body;
    if (manager?.uninstallApp) {
      try {
        await manager.uninstallApp(device.udid, bundleId);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or uninstallApp not supported');
  });

  router.get('/:udid/apps', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    if (manager?.listApps) {
      try {
        const apps = await manager.listApps(device.udid);
        return res.status(200).send(apps);
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or listApps not supported');
  });

  // --- Logs ---

  router.get('/:udid/logs', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    if (manager?.getLogs) {
      try {
        const logs = await manager.getLogs(device.udid);
        return res.status(200).send({ logs });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or getLogs not supported');
  });

  // --- Shell ---

  router.post('/:udid/shell', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { command } = req.body;
    if (!command) return res.status(400).send('Command is required');
    if (manager?.executeShell) {
      try {
        const output = await manager.executeShell(device.udid, command);
        return res.status(200).send({ output });
      } catch (err: any) {
        return res.status(200).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or executeShell not supported');
  });

  // --- Stream Control ---

  router.post('/:udid/stream/start', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device } = resolved;

    // Concurrency protection: block if device is busy with a non-manual session
    const isManuallyControlled =
      (device.platform === 'ios' || device.platform === 'tvos'
        ? iosStream.getStreamStatus(device.udid)
        : androidStream.getStreamStatus(device.udid)) !== undefined;

    if (device.busy && !isManuallyControlled) {
      return res.status(409).send({ success: false, error: 'Device is currently busy with another session.' });
    }

    try {
      let result: any;
      if (device.platform === 'ios' || device.platform === 'tvos') {
        result = await iosStream.startStream(device.udid);
      } else {
        result = await androidStream.startStream(device.udid);
      }

      // Block device for manual control
      if (deps.blockDevice) {
        await deps.blockDevice(device.udid, device.host, `manual_${device.udid}`);
      }

      return res.status(200).send({
        success: true,
        mjpegPort: result.mjpegPort,
        streamUrl: `/xenon/api/control/${device.udid}/stream`,
      });
    } catch (err: any) {
      return res.status(500).send({ success: false, error: err.message });
    }
  });

  router.post('/:udid/stream/stop', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device } = resolved;

    try {
      if (device.platform === 'ios' || device.platform === 'tvos') {
        await iosStream.stopStream(device.udid);
      } else {
        await androidStream.stopStream(device.udid);
      }

      proxyCache.remove(device.udid);

      return res.status(200).send({ success: true });
    } catch (err: any) {
      return res.status(500).send({ success: false, error: err.message });
    }
  });

  router.get('/:udid/stream/status', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device } = resolved;

    if (device.platform === 'ios' || device.platform === 'tvos') {
      const session = iosStream.getStreamStatus(device.udid);
      if (session) {
        return res.status(200).send({
          udid: device.udid,
          status: session.status,
          wdaPort: session.wdaPort,
          mjpegPort: session.mjpegPort,
          startedAt: session.startedAt,
          lastError: session.lastError,
        });
      }
    } else {
      const session = androidStream.getStreamStatus(device.udid);
      if (session) {
        return res.status(200).send({
          udid: device.udid,
          status: session.status,
          mjpegPort: session.mjpegPort,
        });
      }
    }

    return res.status(200).send({
      udid: device.udid,
      status: 'stopped',
      mjpegPort: device.mjpegServerPort,
    });
  });

  router.get('/:udid/stream', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device } = resolved;

    let mjpegPort = device.mjpegServerPort;

    // Auto-start if needed
    if (device.platform === 'ios' || device.platform === 'tvos') {
      const session = iosStream.getStreamStatus(device.udid);
      if (session?.status === 'running') {
        mjpegPort = session.mjpegPort;
      } else {
        try {
          const result = await iosStream.startStream(device.udid);
          mjpegPort = result.mjpegPort;
        } catch (err: any) {
          return res.status(503).send({ error: 'Stream not available', message: err.message });
        }
      }
    } else {
      const session = androidStream.getStreamStatus(device.udid);
      if (session?.status === 'running') {
        mjpegPort = session.mjpegPort;
      } else {
        try {
          const result = await androidStream.startStream(device.udid);
          mjpegPort = result.mjpegPort;
        } catch (err: any) {
          return res.status(503).send({ error: 'Stream not available', message: err.message });
        }
      }
    }

    if (!mjpegPort) {
      return res.status(404).send({ error: 'MJPEG port not found for device' });
    }

    const videoUrl = `http://127.0.0.1:${mjpegPort}`;
    const proxy = proxyCache.getOrCreate(device.udid, videoUrl);

    const streamService = (device.platform === 'ios' || device.platform === 'tvos') ? iosStream : androidStream;
    streamService.updateViewerCount(device.udid, 1);

    req.on('close', () => {
      streamService.updateViewerCount(device.udid, -1);
    });

    try {
      proxy.proxyRequest(req, res);
    } catch (err: any) {
      log.error(`MJPEG proxy error for ${device.udid}: ${err.message}`);
      res.status(500).send({ error: 'Stream proxy error' });
    }
  });

  // --- OmniVision ---

  router.get('/:udid/omni-scan', async (req: Request, res: Response) => {
    if (!deps.omniVision) return res.status(501).send('OmniVision not configured');
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    if (!manager) return res.status(400).send('Manager not found');

    try {
      const mockDriver = {
        sessionId: `manual_${device.udid}`,
        getScreenshot: async () => {
          if (manager.getScreenshot) return await manager.getScreenshot(device.udid);
          throw new Error('Screenshot not supported');
        },
      };
      const result = await deps.omniVision.analyzeScreen(mockDriver);
      return res.status(200).send({ status: 'success', value: result });
    } catch (err: any) {
      return res.status(500).send({ status: 'error', message: err.message });
    }
  });

  router.post('/:udid/test-locator', async (req: Request, res: Response) => {
    if (!deps.omniVision) return res.status(501).send('OmniVision not configured');
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    if (!manager) return res.status(400).send('Manager not found');

    const { strategy, selector } = req.body;
    try {
      const mockDriver = {
        sessionId: `manual_${device.udid}`,
        getScreenshot: async () => {
          if (manager.getScreenshot) return await manager.getScreenshot(device.udid);
          throw new Error('Screenshot not supported');
        },
      };

      let value: any[] = [];
      if (strategy === '-custom:ai-text') {
        value = await deps.omniVision.findByText(mockDriver, selector);
      } else if (strategy === '-custom:ai-icon') {
        const match = await deps.omniVision.findByIcon(mockDriver, selector);
        if (match) value = [match];
      } else {
        return res.status(400).send({ status: 'error', message: `Unsupported strategy: ${strategy}` });
      }
      return res.status(200).send({ status: 'success', value });
    } catch (err: any) {
      return res.status(500).send({ status: 'error', message: err.message });
    }
  });

  // --- Inspector ---

  router.get('/:udid/inspector/snapshot', async (req: Request, res: Response) => {
    if (!deps.inspector) return res.status(501).send('Inspector not configured');
    try {
      const snapshot = await deps.inspector.getSnapshot(req.params.udid);
      return res.status(200).send(snapshot);
    } catch (err: any) {
      return res.status(500).send({ error: err.message });
    }
  });

  return router;
}
