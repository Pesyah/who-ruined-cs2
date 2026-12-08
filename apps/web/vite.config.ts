import { defineConfig, type Connect, type Plugin, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';
import { readdirSync, readFileSync } from 'node:fs';
import { localMapPrefix } from './src/features/match-replay/scene-3d/catalog.js';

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

const replaySource = process.env.WRC_REPLAY_3D_SOURCE;
if (replaySource && !/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/u.test(replaySource)) {
  throw new Error('WRC_REPLAY_3D_SOURCE must be a loopback HTTP origin with an explicit port.');
}
const publicRadarRevisions = readdirSync(new URL('./public/maps/', import.meta.url)).filter(name => /^[a-f0-9]{40}$/.test(name));
const privateRadarRoute = '^/maps/(?!(?:' + publicRadarRevisions.join('|') + ')/)([a-f0-9]{40})/([a-z0-9_]+)\\.png$';
const proxy = {
  '/api': apiProxy(),
  ...(replaySource ? {
    [localMapPrefix]: { target: replaySource, changeOrigin: true },
    [privateRadarRoute]: { target: replaySource, changeOrigin: true,
      rewrite: (path: string) => path.replace(new RegExp(privateRadarRoute), localMapPrefix + '$2/radar-$1.png') },
  } : {}),
};

const noReplaySource: Connect.NextHandleFunction = (request, response, next) => {
  if (replaySource || !request.url?.startsWith(localMapPrefix)) { next(); return; }
  response.writeHead(404, { 'Cache-Control': 'no-store' }).end();
};

const replayRoute: Plugin = {
  name: 'replay-asset-route',
  configureServer(server) { server.middlewares.use(noReplaySource); },
  configurePreviewServer(server) { server.middlewares.use(noReplaySource); },
};

export default defineConfig({
  plugins: [react(), replayRoute],
  optimizeDeps: { include: ['three/addons/utils/SkeletonUtils.js', 'three-mesh-bvh'] },
  define: { __MATCH_MAP_COVERS__: JSON.stringify(covers) },
  server: { port: 5174, strictPort: true, proxy },
  preview: { host: '0.0.0.0', port: 5174, strictPort: true, proxy }
});
