import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Color, DataUtils, FloatType, SRGBColorSpace } from 'three';
import { EXRLoader } from 'three/addons/loaders/EXRLoader.js';
import { mapName, parseMapManifest } from '../src/features/match-replay/scene-3d/asset.js';
import { fileUnder, optionalFileUnder } from './import-export.js';
import { externalDirectory, within } from './local-source.js';
import { publishFile } from './prepare.js';

const [game, viewer, destination, ...maps] = process.argv.slice(2);
if (!game || !viewer || !destination || !maps.length) throw new Error('Provide game, viewer, private directory and map names.');
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const root = await externalDirectory(repo, destination);
const gameRoot = await realpath(game);
if (within(gameRoot, root) || within(root, gameRoot) || within(root, await realpath(repo))) throw new Error('Use an independent private directory.');
const scratchRoot = process.env.WRC_SKY_EXPORT_DIR ? await externalDirectory(repo, process.env.WRC_SKY_EXPORT_DIR) : root;
if (within(gameRoot,scratchRoot) || within(scratchRoot,gameRoot) || within(scratchRoot,await realpath(repo))) throw new Error('Use an independent sky export directory.');

function extract(archive: string, resource: string, to: string) {
  const task = spawnSync(viewer!, ['-i',archive,'-f',resource + '_c','-d','-q','-o',to], {windowsHide:true,encoding:'utf8'});
  if (/No files matched the given filters/u.test(task.stderr + task.stdout)) return false;
  if (task.error || task.status !== 0) throw new Error('Sky export failed for ' + resource + ': ' + (task.error?.message ?? task.stderr));
  return true;
}

function vector(text: string | undefined, fallback: number[]) {
  return text === undefined ? fallback : text.replace(/[[\]"]/gu,'').trim().split(/[,\s]+/u).map(Number);
}

function activeSkies(entities: string[]) {
  return entities.filter(entity => /^classname\s+"env_sky"\s*$/mu.test(entity) &&
    !/^StartDisabled\s+true\s*$/imu.test(entity));
}

for (const map of maps) {
  mapName.parse(map);
  const output = await realpath(join(root,'prepared',map));
  if (!within(root, output)) throw new Error('Invalid map directory.');
  const manifest = parseMapManifest(JSON.parse(await readFile((await fileUnder(output,'preview.json')).path, 'utf8')));
  if (manifest.schemaVersion !== 'wrc-replay-3d-map@2' || manifest.map !== map) throw new Error('Expected an imported map.');
  const scratch = join(scratchRoot,'source','sky',map);
  await mkdir(scratch,{recursive:true});
  const dir = await realpath(scratch);
  if (!within(scratchRoot,dir)) throw new Error('Invalid source directory.');
  const archive = join(gameRoot, 'maps',map+'.vpk');
  const entities = 'maps/'+map+'/entities/default_ents.vents';
  if (!extract(archive, entities, dir)) { console.log(map,'no world entity lump'); continue; }
  const body = await readFile((await fileUnder(dir,entities)).path,'utf8');
  const world = body.split(/^====\d+====\s*$/mu);
  let active = activeSkies(world);
  const archives = [archive];
  if (!active.length) {
    const references = world.filter(e => /^classname\s+"skybox_reference"\s*$/mu.test(e));
    const ref = references.length === 1 ? references[0] : undefined;
    const prefab = ref?.match(/^targetMapName\s+"(maps\/(?:[\w-]+\/)*[\w-]+)\.vmap"/mu)?.[1];
    const angles = vector(ref?.match(/^angles[ \t]+([^\r\n]+)/mu)?.[1], [0,0,0]);
    if (prefab && angles.every(value => value === 0)) {
      const pkg = await optionalFileUnder(gameRoot, prefab + '.vpk');
      const lump = prefab + '/entities/default_ents.vents';
      if (pkg && extract(pkg, lump, dir)) {
        archives.push(pkg);
        const skyWorld = await readFile((await fileUnder(dir,lump)).path, 'utf8');
        active = activeSkies(skyWorld.split(/^====\d+====\s*$/mu));
      }
    }
  }
  // Some worlds repeat the same global sky entity in separate map instances.
  const candidates = active.map(e => ({
    material: e.match(/^skyname\s+(?:resource_name:)?"(materials\/(?:[\w-]+\/)*[\w-]+\.vmat)"\s*$/mu)?.[1],
    angles: vector(e.match(/^angles[ \t]+([^\r\n]+)/mu)?.[1],[0,0,0]),
    tint: vector(e.match(/^tint_color[ \t]+([^\r\n]+)/mu)?.[1],[255,255,255]),
    brightness: Number(e.match(/^brightnessscale[ \t]+"?([-\d.eE+]+)/mu)?.[1] ?? 1),
    local: /^useLocalOffset\s+true\s*$/imu.test(e),
  }));
  const candidate = candidates[0];
  if (!candidate?.material || candidate.local || candidates.some(c => JSON.stringify(c)!==JSON.stringify(candidate))) {
    console.log(map,'no unambiguous active authored sky'); continue;
  }
  const { material, angles, tint } = candidate;
  const community = await optionalFileUnder(dirname(gameRoot), 'csgo_community_addons/'+map+'/'+map+'_dir.vpk');
  if (community) archives.push(community);
  archives.push(join(gameRoot,'pak01_dir.vpk'));
  if (!archives.some(pkg => extract(pkg, material, dir))) {
    console.log(map,'sky material absent'); continue;
  }
  const vmat = await readFile((await fileUnder(dir,material)).path,'utf8');
  const image = vmat.match(/"SkyTexture"\s+"(materials\/(?:[\w-]+\/)*[\w-]+\.exr)"/iu)?.[1];
  if (!image || !/"shader"\s+"sky\.vfx"/iu.test(vmat) || angles.length !== 3 || angles[0] !== 0 || angles[2] !== 0 ||
      tint.length !== 3 || tint.some(v=>!Number.isFinite(v) || v<0 || v>255) || !Number.isFinite(angles[1])) {
    console.log(map,'sky projection or material requires a different decoder'); continue;
  }
  const file = await fileUnder(dir,image);
  if (file.size > 520 * 1024 ** 2) {console.log(map,'sky source exceeds offline decode budget');continue;}
  const bytes = await readFile(file.path);
  const key = Buffer.from('dataWindow\0box2i\0','ascii');
  const offset = bytes.subarray(0,65536).indexOf(key) + key.length + 4;
  if (offset < key.length+4 || offset+16>bytes.length) throw new Error('Missing EXR data window.');
  const width = bytes.readInt32LE(offset+8) - bytes.readInt32LE(offset) + 1;
  const height = bytes.readInt32LE(offset+12) - bytes.readInt32LE(offset+4) + 1;
  if (width !== height*2 || width < 2 || width>8192) {console.log(map,'unsupported sky layout');continue;}
  const source = new EXRLoader().setDataType(FloatType).parse(Uint8Array.from(bytes).buffer);
  if (!(source.data instanceof Float32Array) || source.width !== width || source.height !== height ||
      source.data.length !== width * height * 4) throw new Error('Unexpected EXR pixel layout.');
  const w = Math.min(1024,width), h = w/2;
  const hdr = new Uint16Array(w*h*4);
  const bias = Number(vmat.match(/"g_flBrightnessExposureBias"\s+"([^"]+)"/u)?.[1] ?? 0)
    + Number(vmat.match(/"g_flRenderOnlyExposureBias"\s+"([^"]+)"/u)?.[1] ?? 0);
  const brightness = 2 ** bias * candidate.brightness;
  if (!Number.isFinite(brightness) || brightness<0) throw new Error('Invalid sky exposure.');
  const channels = new Color().setRGB(tint[0]!/255,tint[1]!/255,tint[2]!/255,SRGBColorSpace).multiplyScalar(brightness).toArray();
  // VRF latlong starts at Source +X. Three samples world +X at U=0.5.
  const shift = Math.round(width * (-0.5 + (manifest.calibration.yawDegrees + angles[1]!) / 360));
  for (let y=0;y<h;y++) for (let x=0;x<w;x++) {
    const sum = [0,0,0];
    let count = 0;
    for (let sy=Math.floor(y*height/h);sy<Math.floor((y+1)*height/h);sy++)
      for (let sx=Math.floor(x*width/w);sx<Math.floor((x+1)*width/w);sx++) {
        const index = (sy*width+((sx+shift)%width+width)%width)*4;
        for(let c=0;c<3;c++) sum[c] = sum[c]! + source.data[index+c]!;
        count++;
      }
    const index = (y*w+x)*4;
    for(let c=0;c<3;c++) hdr[index+c]=DataUtils.toHalfFloat(Math.min(65504,Math.max(0,sum[c]!/count*channels[c]!)));
    hdr[index+3]=0x3c00;
  }
  const data = Buffer.from(hdr.buffer);
  const hash = createHash('sha256').update(data).digest('hex');
  await publishFile(output,'sky-'+hash+'.bin',data);
  await publishFile(output,'sky-'+manifest.sourceSha256+'.json',JSON.stringify({schemaVersion:'wrc-replay-sky@1',
    sourceSha256:manifest.sourceSha256,textureSha256:hash,width:w,height:h}),true);
  console.log(map,material,w,h);
}
