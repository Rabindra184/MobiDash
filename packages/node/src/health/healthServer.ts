import http from 'node:http';

let server: http.Server | null = null;

export async function startHealthServer(port: number): Promise<void> {
  if (server) return;

  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      if (req.url === '/xenon/health' && req.method === 'GET') {
        const body = JSON.stringify({ status: 'ok', ts: new Date().toISOString() });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    server.listen(port, () => {
      resolve();
    });
  });
}

export async function stopHealthServer(): Promise<void> {
  if (!server) return;
  return new Promise((resolve) => {
    server!.close(() => {
      server = null;
      resolve();
    });
  });
}
