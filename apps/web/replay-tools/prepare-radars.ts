import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { replayRadarCalibrationSchema } from '@who-ruined/contracts';
import { fileUnder } from './import-export.js';
import { externalDirectory, within } from './local-source.js';
import { publishFile } from './prepare.js';

const [bundle] = process.argv.slice(2);
if (!bundle) throw new Error('Provide the external private bundle directory.');
const root = await externalDirectory(fileURLToPath(new URL('../../../', import.meta.url)), bundle);
const source = await realpath(join(root, 'source', 'radar'));
const output = await realpath(join(root, 'prepared'));
if (!within(root, source) || !within(root, output)) throw new Error('Invalid private directories.');
const rows = [];
for (const map of (await readdir(source)).sort()) {
  if (!/^(ar|cs|de)_[a-z0-9_]+$/.test(map)) throw new Error('Invalid map folder.');
  const overview = await fileUnder(source, map + '/resource/overviews/' + map + '.txt');
  if (overview.size > 8192) throw new Error('Unsupported private radar overview.');
  const text = await readFile(overview.path, 'utf8');
  if (!text.trimStart().startsWith('"' + map + '"') || /verticalsections/i.test(text)) throw new Error('Expected an exact, single-floor overview.');
  function value(name: string) {
    const matches = [...text.matchAll(new RegExp('"' + name + '"\\s+"([-+0-9.]+)"','g'))];
    if (matches.length !== 1) throw new Error('Missing or ambiguous overview field ' + name);
    return Number(matches[0]![1]);
  }
  const image = await fileUnder(source,map + '/panorama/images/overheadmaps/' + map + '_radar_tga.png');
  if (image.size > 10 * 1024 ** 2) throw new Error('Private radar exceeds the byte limit.');
  const bytes = await readFile(image.path);
  const meta = await sharp(bytes).metadata();
  if (meta.format !== 'png' || meta.width !== meta.height || ![1024,2048].includes(meta.width)) throw new Error('Unexpected image dimensions.');
  const revision = createHash('sha256').update(text).update(bytes).digest('hex').slice(0,40);
  const imageUrl = '/maps/' + revision + '/' + map + '.png';
  rows.push(replayRadarCalibrationSchema.parse({ map, id:map+'-radar@'+revision.slice(0,12), imageWidth:1024,imageHeight:1024,
    posX:value('pos_x'),posY:value('pos_y'),scale:value('scale'),rotate:/"rotate"/i.test(text) ? value('rotate') : 0,
    source:'VALVE_OVERVIEW_METADATA',sourceVersion:'Local Valve overview '+revision, imageUrl,
    layers:[{id:'default',imageUrl,minZ:null,maxZ:null}] }));
  const dir = join(output,map);
  await mkdir(dir,{recursive:true});
  if (!within(output,await realpath(dir))) throw new Error('Invalid output directory.');
  await publishFile(dir,'radar-'+revision+'.png',bytes);
}
await publishFile(output,'private-radars.json',JSON.stringify(rows),true);
console.log('Prepared private radars:', rows.map(r => r.map).join(', '));
