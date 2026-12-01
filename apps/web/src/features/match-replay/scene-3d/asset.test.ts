import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseMapManifest, readSceneBundle, sourceAim, sourcePosition, validateGlb } from './asset.js';

// Synthetic coordinate measurements and GLB container, with no Valve geometry.
const fixture = {
  schemaVersion: 'wrc-replay-3d-map@1', map: 'de_dust2', revision: 'synthetic-only', glbSha256: 'a'.repeat(64),
  calibration: { scale: .02, yawDegrees: 90, origin: [7, 3, 10] },
  checkpoints: [
    { name: 'Origin', game: [0, 0, 0], scene: [7, 3, 10] },
    { name: 'Forward', game: [100, 0, 0], scene: [7, 3, 8] },
    { name: 'Higher', game: [0, 100, 50], scene: [5, 4, 10] },
  ],
};

function glb(overrides: object = {}): ArrayBuffer {
  const json = JSON.stringify({ asset: { version: '2.0' }, meshes: [{}], buffers: [{ byteLength: 4 }], ...overrides });
  const encoded = new TextEncoder().encode(json.padEnd(Math.ceil(json.length / 4) * 4, ' '));
  const bytes = new ArrayBuffer(32 + encoded.byteLength);
  const view = new DataView(bytes);
  [0x46546c67, 2, bytes.byteLength, encoded.length, 0x4e4f534a].forEach((value, index) => view.setUint32(index * 4, value, true));
  new Uint8Array(bytes).set(encoded, 20);
  view.setUint32(20 + encoded.length, 4, true);
  view.setUint32(24 + encoded.length, 0x004e4942, true);
  return bytes;
}

describe('local 3D asset and calibration', () => {
  it('projects horizontal rotation, vertical height, and downward aim in the same scene coordinates', () => {
    const manifest = parseMapManifest(fixture);
    for (const { game, scene } of manifest.checkpoints) {
      const actual = sourcePosition(...game, manifest.calibration);
      scene.forEach((value, index) => expect(actual[index]).toBeCloseTo(value));
    }
    expect(sourceAim(0, 0, 0)).toEqual([1, -0, -0]);
    expect(sourceAim(90, 45, 0)[1]).toBeCloseTo(-Math.SQRT1_2);
    expect(sourceAim(90, 45, 0)[2]).toBeCloseTo(-Math.SQRT1_2);
    expect(sourceAim(0, 0, 90)[2]).toBeCloseTo(-1);
    expect(manifest.verifiedDemoSha256).toEqual([]);
  });

  it('rejects unsupported maps, collinear checks, and inconsistent calibration', () => {
    expect(() => parseMapManifest({ ...fixture, map: 'de_mirage' })).toThrow('bundle');
    expect(() => parseMapManifest({ ...fixture, checkpoints: [fixture.checkpoints[0], fixture.checkpoints[1], fixture.checkpoints[1]] })).toThrow('bundle');
    expect(() => parseMapManifest({ ...fixture, calibration: { ...fixture.calibration, scale: .03 } })).toThrow('bundle');
  });

  it('rejects external GLB resources and truncated data before invoking the loader', () => {
    expect(() => validateGlb(glb())).not.toThrow();
    expect(() => validateGlb(glb({ buffers: [{ uri: 'https://example.invalid/external.bin' }] }))).toThrow('bundle');
    expect(() => validateGlb(glb({ images: [{ uri: 'external.png' }] }))).toThrow('bundle');
    expect(() => validateGlb(glb().slice(0, -1))).toThrow('bundle');
  });

  it('pairs local files by the exact GLB checksum', async () => {
    const bytes = glb();
    const digest = createHash('sha256').update(Buffer.from(bytes)).digest('hex');
    const binary = new File([bytes], 'synthetic.glb');
    const manifest = new File([JSON.stringify({ ...fixture, glbSha256: digest })], 'synthetic.json');
    await expect(readSceneBundle({ glb: binary, manifest })).resolves.toMatchObject({ manifest: { glbSha256: digest } });
    await expect(readSceneBundle({ glb: binary, manifest: new File([JSON.stringify(fixture)], 'mismatch.json') })).rejects.toThrow('bundle');
  });
});
