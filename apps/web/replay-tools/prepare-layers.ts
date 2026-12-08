import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { z } from 'zod';
import { mapName, parseMapManifest } from '../src/features/match-replay/scene-3d/asset.js';
import { fileUnder, optionalFileUnder } from './import-export.js';
import { publishFile } from './prepare.js';
import { externalDirectory, within } from './local-source.js';

const [game, viewer, destination, ...maps] = process.argv.slice(2);
if (!game || !viewer || !destination || !maps.length) throw new Error('Provide csgo directory, Viewer CLI, private output root and map names.');
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const root = await externalDirectory(repo, destination);
const gameRoot = await realpath(game);
if (within(gameRoot, root) || within(root, gameRoot) || within(root, await realpath(repo))) throw new Error('Use a separate private folder.');
const parameters = z.object({
  Name: z.string(), ShaderName: z.literal('csgo_lightmappedgeneric.vfx'),
  IntParams: z.object({ F_LAYERS: z.literal(1), F_FANCY_BLENDING: z.union([z.literal(1), z.literal(2), z.literal(3)]), F_TEXTURETRANSFORMS: z.literal(0).optional() }),
  TextureParams: z.object({ g_tLayer2Color: z.string(), g_tBlendModulation: z.string(), g_tLayer2NormalRoughness: z.string(), g_tLayer2AmbientOcclusion: z.string() }),
});
for (const map of maps) {
  mapName.parse(map);
  const output = await realpath(join(root, 'prepared', map));
  if (!within(root, output)) throw new Error('Invalid map directory.');
  const manifest = parseMapManifest(JSON.parse(await readFile((await fileUnder(output, 'preview.json')).path, 'utf8')));
  if (manifest.schemaVersion !== 'wrc-replay-3d-map@2' || manifest.map !== map) throw new Error('Expected an imported map.');
  const scene = await fileUnder(root, 'source/' + map + '/' + map + '.gltf');
  if (scene.size > 24 * 1024 ** 2) throw new Error('Excessive map metadata.');
  const raw = z.object({ materials: z.array(z.object({ extras: z.object({ vmat: z.unknown() }).optional() })).max(16000) })
    .parse(JSON.parse(await readFile(scene.path, 'utf8')));
  const materials = raw.materials.map(m => parameters.safeParse(m.extras?.vmat)).flatMap(p => p.success ? [p.data] : []);
  if (!materials.length) { console.log(map, 'no supported layer materials'); continue; }
  const names = [...new Set(materials.flatMap(m => Object.values(m.TextureParams)))];
  if (names.some(n => !/^materials\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.vtex$/u.test(n)) || names.length > 256) throw new Error('Unexpected texture references.');
  const input = join(root, 'source', 'layer-input', map);
  await mkdir(input, { recursive: true });
  const dir = await realpath(input);
  if (!within(root, dir)) throw new Error('Invalid texture directory.');
  const community = await optionalFileUnder(dirname(gameRoot), 'csgo_community_addons/'+map+'/'+map+'_dir.vpk');
  for (const archive of [join(gameRoot, 'pak01_dir.vpk'), community, join(gameRoot, 'maps', map + '.vpk')]) {
    if (!archive) continue;
    for (let i = 0; i < names.length; i += 32) {
      const result = spawnSync(viewer, ['-i', archive, '-f', names.slice(i,i+32).map(n => n+'_c').join(','), '-d','--texture_decode_flags','none','-q','-o',dir], { windowsHide: true });
      const absent = /No files matched the given filters/.test(String(result.stderr));
      if (result.error || (result.status !== 0 && !absent)) throw new Error('Texture extraction failed for ' + map + ': ' + (result.error?.message ?? result.stderr?.toString() ?? '') + (result.stdout?.toString().slice(-800) ?? ''));
    }
  }
  const textures = new Map<string,string>();
  const side = Math.min(256, Math.floor(Math.sqrt(2_000_000 / names.length)));
  for (const name of names) {
    let file;
    try { file = await fileUnder(dir, name.replace(/\.vtex$/u,'.png')); }
    catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue; throw error; }
    const bytes = await sharp(file.path, { limitInputPixels: 64_000_000 }).resize({width:side,height:side,fit:'inside',withoutEnlargement:true}).png().toBuffer();
    const hash = createHash('sha256').update(bytes).digest('hex');
    await publishFile(output,'layer-'+hash+'.png',bytes);
    textures.set(name,hash);
  }
  const entries = materials.flatMap(m => {
    const color = textures.get(m.TextureParams.g_tLayer2Color), mask = textures.get(m.TextureParams.g_tBlendModulation);
    const normal = textures.get(m.TextureParams.g_tLayer2NormalRoughness), ao = textures.get(m.TextureParams.g_tLayer2AmbientOcclusion);
    return color && mask ? [{ material: m.Name, color, mask, normal, ao }] : [];
  });
  const file = 'layers-' + manifest.sourceSha256 + '.json';
  await publishFile(output,file,JSON.stringify({schemaVersion:'wrc-replay-layers@1',sourceSha256:manifest.sourceSha256,entries}),true);
  console.log(map, entries.length, '/', materials.length, 'materials;', textures.size, 'textures');
}
