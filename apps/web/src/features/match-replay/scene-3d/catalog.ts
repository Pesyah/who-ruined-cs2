import { exportedAssetBytes, mapName, maxAssetBytes, maxManifestBytes, parseMapManifest, ReplaySceneError, sha256, verifySceneBuffer, type MapManifest } from './asset.js';

export const localMapPrefix = '/_replay-3d/';
export const previewManifestFile = 'preview.json';

export const highManifestFile = 'preview-high.json';

let recentImport: { sha256: string; bytes: ArrayBuffer } | undefined;

export async function fetchResource(url: string, limit: number, mimeType: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetch(url, { signal, redirect: 'error', mode: 'same-origin', credentials: 'same-origin' })
    .catch(() => {
      signal.throwIfAborted();
      throw new ReplaySceneError('source');
    });
  if (response.status === 404) {
    await response.body?.cancel();
    throw new ReplaySceneError('missing');
  }
  if (response.status >= 500) {
    await response.body?.cancel();
    throw new ReplaySceneError('source');
  }
  const size = Number(response.headers.get('content-length'));
  if (!response.ok || response.headers.get('content-type')?.split(';')[0]?.trim() !== mimeType
    || !Number.isSafeInteger(size) || size <= 0 || size > limit) {
    await response.body?.cancel();
    throw new ReplaySceneError('bundle');
  }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== size) throw new ReplaySceneError('bundle');
  return bytes;
}

export async function readPreparedScene(map: string, demoSha: string, signal: AbortSignal, highQuality = false): Promise<{ manifest: MapManifest; bytes: ArrayBuffer }> {
  if (!mapName.safeParse(map).success || !sha256.safeParse(demoSha).success) throw new ReplaySceneError('missing');
  if (!globalThis.crypto?.subtle) throw new ReplaySceneError('secure-origin');
  const root = localMapPrefix + map + '/';
  const exact = await fetchResource(root + 'demo-' + demoSha + '.json', maxManifestBytes, 'application/json', signal)
    .catch((error: unknown) => {
      if (!(error instanceof ReplaySceneError) || error.reason !== 'missing') throw error;
      return null;
    });
  // The exact recording binding always wins. Fall back only on an absent optional profile.
  const high = !exact && highQuality ? await fetchResource(root + highManifestFile, maxManifestBytes, 'application/json', signal)
    .catch((error: unknown) => {
      if (error instanceof ReplaySceneError && error.reason === 'missing') return null;
      throw error;
    }) : null;
  const manifestBytes = exact ?? high ?? await fetchResource(root + previewManifestFile, maxManifestBytes, 'application/json', signal);
  const binding = parseMapManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)));
  const validBinding = exact ? binding.schemaVersion === 'wrc-replay-3d-map@1'
    && binding.verifiedDemoSha256.includes(demoSha) : binding.verifiedDemoSha256.length === 0;
  if (binding.map !== map || !validBinding) throw new ReplaySceneError('bundle');
  const imported = binding.schemaVersion === 'wrc-replay-3d-map@2';
  if (imported && recentImport?.sha256 === binding.glbSha256) {
    return { manifest: binding, bytes: recentImport.bytes };
  }
  recentImport = undefined;
  const limit = imported ? exportedAssetBytes : maxAssetBytes;
  const bytes = await fetchResource(root + 'scene-' + binding.glbSha256 + '.glb', limit, 'model/gltf-binary', signal);
  await verifySceneBuffer(binding, bytes);
  signal.throwIfAborted();
  // Large GLBs can exceed the HTTP cache's per-entry limit. Retain one verified
  // binary for switching rounds or views while releasing all WebGL resources.
  if (imported) recentImport = { sha256: binding.glbSha256, bytes };
  return { manifest: binding, bytes };
}
