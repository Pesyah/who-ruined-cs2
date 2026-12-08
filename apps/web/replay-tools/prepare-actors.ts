import { createHash } from 'node:crypto';
import { readFile, mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeIO, type GLTF } from '@gltf-transform/core';
import { dedup, prune } from '@gltf-transform/functions';
import sharp from 'sharp';
import { fileUnder } from './import-export.js';
import { externalDirectory, within } from './local-source.js';
import { publishFile } from './prepare.js';
import { validateGlb } from '../src/features/match-replay/scene-3d/asset.js';
import { z } from 'zod';

const [sourcePath, cachePath, actorDirectory = 'actors-runtime'] = process.argv.slice(2);
if (!sourcePath || !cachePath) throw new Error('Provide the private export root and private cache directory.');
if (!['actors-world','actors-runtime'].includes(actorDirectory)) throw new Error('Invalid world-animation source folder.');
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const source = await externalDirectory(repo, sourcePath);
const cache = await externalDirectory(repo, cachePath);
if (within(source, cache) || within(cache, source)) throw new Error('Use separate input and output directories.');
await mkdir(join(cache, 'actors'), { recursive: true });
const out = await realpath(join(cache, 'actors'));
if (!within(cache, out)) throw new Error('Output directory escapes the private cache.');
const entries: Record<string, string> = {};
const weapons = z.record(z.string().regex(/^[a-z0-9_]+$/u), z.string()).parse(
  JSON.parse(await readFile(new URL('./weapon-models.json', import.meta.url), 'utf8')));
const extraWeapons: Record<string, string> = {};
const originalCatalogue = new Set(['ctm_sas', 'tm_phoenix', 'ak47', 'awp', 'glock', 'm4a1_silencer']);
for (const name of ['ctm_sas', 'tm_phoenix', ...Object.keys(weapons)]) {
  const agent = name === 'ctm_sas' || name === 'tm_phoenix';
  const dir = await realpath(join(source, agent ? actorDirectory : 'weapons', name));
  if (!within(source, dir)) throw new Error('Source directory escapes the export root.');
  const metadata = await fileUnder(dir, name + '.gltf');
  if (metadata.size > 4 * 1024 ** 2) throw new Error('Use a bounded world-animation export.');
  const json = JSON.parse(await readFile(metadata.path, 'utf8')) as GLTF.IGLTF;
  if (!json.asset.generator?.startsWith('Source 2 Viewer 21.2.0.0') || json.buffers?.length !== 1 ||
      !json.buffers[0]?.uri || !json.images?.length || json.images.length > 64 || json.extensionsRequired?.length) {
    throw new Error('Unexpected actor export.');
  }
  const buffer = json.buffers[0];
  const geometry = await fileUnder(dir, buffer.uri!);
  if (geometry.size > 24 * 1024 ** 2 || geometry.size !== buffer.byteLength) throw new Error('Unexpected actor geometry size.');
  const resources: Record<string, Uint8Array<ArrayBuffer>> = Object.create(null);
  resources[buffer.uri!] = Uint8Array.from(await readFile(geometry.path));
  for (const image of json.images) {
    if (!image.uri) throw new Error('Expected local image.');
    const file = await fileUnder(dir, image.uri);
    if (file.size > 64 * 1024 ** 2) throw new Error('Unexpected texture size.');
    resources[image.uri] = Uint8Array.from(await sharp(file.path, { limitInputPixels: 64_000_000 })
      .resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true }).png().toBuffer());
  }
  const io = new NodeIO();
  const doc = await io.readJSON({ json, resources });
  const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0]!;
  for (const node of scene.listChildren()) {
    const n = node.getName();
    if (agent ? n !== name && !n.startsWith(name + '.thirdperson_') : node.getMesh() && !n.endsWith('.body_hd')) {
      scene.removeChild(node);
    }
  }
  for (const clip of doc.getRoot().listAnimations()) {
    if (!clip.getName().startsWith('animation/anims/world/')) { clip.dispose(); continue; }
    clip.setName(clip.getName().split('/').pop()!);
    for (const channel of clip.listChannels()) {
      if (channel.getTargetNode()?.getName() === 'root_motion' && channel.getTargetPath() === 'translation') channel.dispose();
    }
  }
  await doc.transform(prune({ keepLeaves: true }), dedup());
  if (!doc.getRoot().listMeshes().some(mesh => mesh.listPrimitives().length) ||
      !doc.getRoot().listNodes().some(node => node.getName() === (agent ? 'wpn' : 'weapon'))) {
    throw new Error('Missing world mesh or attachment joint for ' + name);
  }
  const bytes = await io.writeBinary(doc);
  validateGlb(bytes, 24 * 1024 ** 2, true);
  const hash = createHash('sha256').update(bytes).digest('hex');
  await publishFile(out, 'scene-' + hash + '.glb', bytes);
  if (originalCatalogue.has(name)) entries[name] = hash;
  else extraWeapons[name] = hash;
  console.log(name, bytes.byteLength, doc.getRoot().listAnimations().length);
}
await publishFile(out, 'catalog.json', JSON.stringify({ schemaVersion: 'wrc-replay-actors@1', entries }), true);
await publishFile(out, 'weapons.json', JSON.stringify({ schemaVersion: 'wrc-replay-weapons@1', entries: extraWeapons }), true);
