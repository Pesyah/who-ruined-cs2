import { z } from 'zod';

const point = z.tuple([z.number(), z.number(), z.number()]);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const calibration = z.strictObject({
  scale: z.number().min(.0001).max(10),
  yawDegrees: z.number().min(-360).max(360),
  origin: point,
});
const manifestSchema = z.strictObject({
  schemaVersion: z.literal('wrc-replay-3d-map@1'),
  map: z.literal('de_dust2'),
  revision: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u),
  glbSha256: sha256,
  calibration,
  checkpoints: z.array(z.strictObject({ name: z.string().trim().min(1).max(100), game: point, scene: point })).min(3).max(16),
  verifiedDemoSha256: z.array(sha256).max(256).default([]),
});

export type MapManifest = z.infer<typeof manifestSchema>;
export type MapCalibration = MapManifest['calibration'];
export type ScenePoint = z.infer<typeof point>;
export type LocalSceneFiles = { glb: File; manifest: File };
export type SceneFailure = 'bundle' | 'context' | 'secure-origin';

export class ReplaySceneError extends Error {
  constructor(readonly reason: SceneFailure) {
    super(reason);
  }
}

const degrees = Math.PI / 180;
const maxManifestBytes = 32 * 1024;
const maxAssetBytes = 96 * 1024 * 1024;
const maxGlbMetadataBytes = 4 * 1024 * 1024;

export function sourceDirection(x: number, y: number, z: number, yawDegrees: number): ScenePoint {
  const angle = yawDegrees * degrees;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return [x * cos - y * sin, z, -x * sin - y * cos];
}

export function sourcePosition(x: number, y: number, z: number, transform: MapCalibration): ScenePoint {
  const [dx, dy, dz] = sourceDirection(x, y, z, transform.yawDegrees);
  return [transform.origin[0] + dx * transform.scale, transform.origin[1] + dy * transform.scale,
    transform.origin[2] + dz * transform.scale];
}

export function sourceAim(yaw: number, pitch: number, mapYaw: number): ScenePoint {
  const vertical = pitch * degrees;
  const horizontal = yaw * degrees;
  const flat = Math.cos(vertical);
  return sourceDirection(flat * Math.cos(horizontal), flat * Math.sin(horizontal), -Math.sin(vertical), mapYaw);
}

export function parseMapManifest(input: unknown): MapManifest {
  const result = manifestSchema.safeParse(input);
  if (!result.success) throw new ReplaySceneError('bundle');
  const manifest = result.data;
  const [first, ...others] = manifest.checkpoints;
  const [x0, y0] = first!.game;
  const spansPlane = others.some(({ game: [x1, y1] }) => others.some(({ game: [x2, y2] }) =>
    Math.abs((x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)) > 1));
  if (!spansPlane || others.every(({ game }) => Math.abs(game[2] - first!.game[2]) < 1)
    || manifest.checkpoints.some(({ game, scene }) => {
      const actual = sourcePosition(...game, manifest.calibration);
      return Math.hypot(actual[0] - scene[0], actual[1] - scene[1], actual[2] - scene[2]) > .25;
    })) throw new ReplaySceneError('bundle');
  return manifest;
}

const glbMetadata = z.object({
  asset: z.object({ version: z.literal('2.0') }),
  buffers: z.array(z.object({ uri: z.never().optional() })).length(1),
  images: z.array(z.object({ uri: z.never().optional(), bufferView: z.number().int().nonnegative() })).max(128).optional(),
  meshes: z.array(z.unknown()).min(1).max(2_000),
  nodes: z.array(z.unknown()).max(4_000).optional(),
  animations: z.array(z.never()).max(0).optional(),
  skins: z.array(z.never()).max(0).optional(),
});

export function validateGlb(bytes: ArrayBuffer): void {
  if (bytes.byteLength < 28 || bytes.byteLength > maxAssetBytes) throw new ReplaySceneError('bundle');
  const header = new DataView(bytes);
  const jsonLength = header.getUint32(12, true);
  const binStart = 20 + jsonLength;
  if (header.getUint32(0, true) !== 0x46546c67 || header.getUint32(4, true) !== 2
    || header.getUint32(8, true) !== bytes.byteLength || header.getUint32(16, true) !== 0x4e4f534a
    || jsonLength > maxGlbMetadataBytes || jsonLength % 4 !== 0 || binStart + 8 > bytes.byteLength
    || header.getUint32(binStart + 4, true) !== 0x004e4942
    || binStart + 8 + header.getUint32(binStart, true) !== bytes.byteLength) throw new ReplaySceneError('bundle');
  const json: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes, 20, jsonLength)));
  if (!glbMetadata.safeParse(json).success) throw new ReplaySceneError('bundle');
}

export async function readSceneBundle(files: LocalSceneFiles): Promise<{ manifest: MapManifest; bytes: ArrayBuffer }> {
  if (files.manifest.size > maxManifestBytes || files.glb.size > maxAssetBytes) throw new ReplaySceneError('bundle');
  if (!globalThis.crypto?.subtle) throw new ReplaySceneError('secure-origin');
  const manifest = parseMapManifest(JSON.parse(await files.manifest.text()));
  const bytes = await files.glb.arrayBuffer();
  validateGlb(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  if (hex !== manifest.glbSha256) throw new ReplaySceneError('bundle');
  return { manifest, bytes };
}
