import { DataTexture, EquirectangularReflectionMapping, HalfFloatType, LinearFilter, LinearSRGBColorSpace, RGBAFormat } from 'three';
import { z } from 'zod';
import { maxManifestBytes, ReplaySceneError, sha256, type MapManifest } from './asset.js';
import { fetchResource, localMapPrefix } from './catalog.js';

export const skyManifest = z.strictObject({
  schemaVersion: z.literal('wrc-replay-sky@1'),
  sourceSha256: sha256,
  textureSha256: sha256,
  width: z.number().int().positive().max(1024),
  height: z.number().int().positive().max(512),
}).refine(value => value.width === value.height * 2);

export async function readMapSky(manifest: MapManifest, signal: AbortSignal) {
  if (manifest.schemaVersion !== 'wrc-replay-3d-map@2') return null;
  const root = localMapPrefix + manifest.map + '/';
  const info = await fetchResource(root + 'sky-' + manifest.sourceSha256 + '.json', maxManifestBytes, 'application/json', signal)
    .catch((error: unknown) => {
      if (error instanceof ReplaySceneError && error.reason === 'missing') return null;
      throw error;
    });
  if (!info) return null;
  const sky = skyManifest.parse(JSON.parse(new TextDecoder().decode(info)));
  if (sky.sourceSha256 !== manifest.sourceSha256) throw new ReplaySceneError('bundle');
  const length = sky.width * sky.height * 8;
  const bytes = await fetchResource(root + 'sky-' + sky.textureSha256 + '.bin', length, 'application/octet-stream', signal);
  if (bytes.byteLength !== length) throw new ReplaySceneError('bundle');
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(hash, n => n.toString(16).padStart(2, '0')).join('') !== sky.textureSha256) throw new ReplaySceneError('bundle');
  signal.throwIfAborted();
  const texture = new DataTexture(new Uint16Array(bytes), sky.width, sky.height, RGBAFormat, HalfFloatType);
  texture.colorSpace = LinearSRGBColorSpace;
  texture.mapping = EquirectangularReflectionMapping;
  texture.magFilter = texture.minFilter = LinearFilter;
  texture.needsUpdate = true;
  return texture;
}
