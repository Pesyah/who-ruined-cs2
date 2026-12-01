import { defineConfig, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';

// Keep historical radar revisions available for replays. Only the active one dresses new reports.
const catalogue: { revision: string } = JSON.parse(readFileSync(new URL('../../scripts/radar-catalog.json', import.meta.url), 'utf8'));
const manifest: { maps: Record<string, { calibration: { imageUrl: string } }> } = JSON.parse(
  readFileSync(new URL(`./public/maps/${catalogue.revision}/manifest.json`, import.meta.url), 'utf8'),
);
const covers = Object.fromEntries(Object.entries(manifest.maps).map(([name, entry]) => [name, entry.calibration.imageUrl]));

function apiProxy(): ProxyOptions {
  return {
    target: process.env.API_URL ?? 'http://127.0.0.1:5173',
    changeOrigin: true,
    configure(proxy) {
      proxy.on('proxyReq', (request, incoming) => {
        // Vite is the browser's origin in development. Preserve any other
        // Origin for the upstream to validate.
        if (incoming.headers.origin === `http://${incoming.headers.host}`) request.removeHeader('origin');
      });
    },
  };
}

export default defineConfig({
  plugins: [react()],
  define: { __MATCH_MAP_COVERS__: JSON.stringify(covers) },
  server: { port: 5174, strictPort: true, proxy: { '/api': apiProxy() } },
  preview: { host: '0.0.0.0', port: 5174, strictPort: true, proxy: { '/api': apiProxy() } }
});
