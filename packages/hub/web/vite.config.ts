import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  root:     path.resolve(__dirname),
  base:     '/xenon/',
  plugins:  [react()],
  build: {
    outDir:      path.resolve(__dirname, 'dist'),
    emptyOutDir: true,
    sourcemap:   true,
    chunkSizeWarningLimit: 800,
  },
  server: {
    port: 5173,
    proxy: {
      '/xenon/api':    'http://localhost:4723',
      '/xenon/health': 'http://localhost:4723',
      // The live inspector's Appium session (docs/adr/0042).
      '/wd/hub':       'http://localhost:4723',
      '/socket.io':    { target: 'ws://localhost:4723', ws: true },
    },
  },
});
