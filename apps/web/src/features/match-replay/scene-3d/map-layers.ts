import { Color, Mesh, MeshStandardMaterial, RepeatWrapping, ShaderChunk, SRGBColorSpace, Texture, type Object3D } from 'three';
import { z } from 'zod';
import { ReplaySceneError, maxManifestBytes, sha256, type MapManifest } from './asset.js';
import { fetchResource, localMapPrefix } from './catalog.js';

const layerManifest = z.object({
  schemaVersion: z.literal('wrc-replay-layers@1'), sourceSha256: sha256,
  entries: z.array(z.object({material:z.string().max(512), color:sha256, mask:sha256, normal:sha256.optional(), ao:sha256.optional()})).max(256),
});
const materialParams = z.object({
  Name: z.string(), ShaderName: z.literal('csgo_lightmappedgeneric.vfx'),
  IntParams: z.object({ F_LAYERS:z.literal(1), F_FANCY_BLENDING:z.union([z.literal(1),z.literal(2),z.literal(3)]), F_TEXTURETRANSFORMS:z.literal(0).optional() }),
  FloatParams: z.record(z.string(),z.number()), VectorParams: z.record(z.string(),z.array(z.number()).length(4)),
});
const tint = (v: number[] | undefined) => new Color().setRGB(v?.[0] ?? 1, v?.[1] ?? 1, v?.[2] ?? 1, SRGBColorSpace);

export async function applyMapLayers(model: Object3D, manifest: MapManifest, signal: AbortSignal) {
  const textures = new Map<string,Texture>();
  const release = () => { for (const t of textures.values()) { (t.image as ImageBitmap).close(); t.dispose(); } textures.clear(); };
  if (manifest.schemaVersion !== 'wrc-replay-3d-map@2') return release;
  const root = localMapPrefix + manifest.map + '/';
  let foundManifest = false;
  let pixels = 0;
  async function getTexture(id: string, color: boolean) {
    const key = id + (color ? '-color' : '-mask');
    const previous = textures.get(key);
    if (previous) return previous;
    const bytes = await fetchResource(root + 'layer-' + id + '.png', 384 * 1024, 'image/png', signal);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const header = new DataView(bytes);
    if (bytes.byteLength < 24 || header.getUint32(0) !== 0x89504e47 || header.getUint32(12) !== 0x49484452 ||
      [...digest].map(n => n.toString(16).padStart(2,'0')).join('') !== id) throw new ReplaySceneError('bundle');
    const width = header.getUint32(16), height = header.getUint32(20);
    pixels += width * height;
    if (!width || !height || Math.max(width,height) > 256 || pixels > 2_000_000) throw new ReplaySceneError('bundle');
    const bitmap = await createImageBitmap(new Blob([bytes], {type:'image/png'}), {colorSpaceConversion:'none',premultiplyAlpha:'none'});
    if (signal.aborted) { bitmap.close(); signal.throwIfAborted(); }
    const texture = new Texture(bitmap);
    texture.wrapS = texture.wrapT = RepeatWrapping;
    if (color) texture.colorSpace = SRGBColorSpace;
    texture.flipY = false;
    texture.needsUpdate = true;
    textures.set(key,texture);
    return texture;
  }
  try {
    const bytes = await fetchResource(root+'layers-'+manifest.sourceSha256+'.json',maxManifestBytes,'application/json',signal);
    foundManifest = true;
    const table = layerManifest.parse(JSON.parse(new TextDecoder().decode(bytes)));
    if (table.sourceSha256 !== manifest.sourceSha256) throw new ReplaySceneError('bundle');
    const index = new Map(table.entries.map(entry => [entry.material, entry]));
    const targets = new Set<MeshStandardMaterial>();
    model.traverse(node => {
      if (!(node instanceof Mesh) || !node.geometry.getAttribute('_texcoord_4')) return;
      for (const m of [node.material].flat()) if (m instanceof MeshStandardMaterial && m.map) targets.add(m);
    });
    for (const m of targets) {
      const parsed = materialParams.safeParse(m.userData.vmat);
      if (!parsed.success) continue;
      const {Name,IntParams,FloatParams,VectorParams} = parsed.data;
      const layer = index.get(Name);
      if (!layer) continue;
      const color = await getTexture(layer.color,true), mask = await getTexture(layer.mask,false);
      const normalRoughness = layer.normal ? await getTexture(layer.normal,false) : undefined;
      const occlusion = layer.ao ? await getTexture(layer.ao,false) : undefined;
      m.onBeforeCompile = shader => {
        Object.assign(shader.uniforms, {
          layerColor:{value:color}, layerMask:{value:mask}, layerTint:{value:tint(VectorParams.g_vLayer2Tint)},
          borderTint:{value:tint(VectorParams.g_vLayerBorderTint)}, layerMode:{value:IntParams.F_FANCY_BLENDING},
          layerSoftness:{value:FloatParams.g_flBlendSoftness ?? .5}, borderOffset:{value:FloatParams.g_flLayerBorderOffset ?? 0},
          borderStrength:{value:FloatParams.g_flLayerBorderStrength ?? .5}, borderSoftness:{value:FloatParams.g_flLayerBorderSoftness ?? .5},
        });
        if (normalRoughness) {
          shader.uniforms.layerNormalRoughness = { value: normalRoughness };
          shader.fragmentShader = 'uniform sampler2D layerNormalRoughness;\n' + shader.fragmentShader
            .replace('#include <normal_fragment_maps>', ShaderChunk.normal_fragment_maps.replace('mapN.xy *= normalScale;', `vec2 packedN=texture2D(layerNormalRoughness,vMapUv).rg;
vec2 hemi=vec2(packedN.r+packedN.g-1.003922,packedN.r-packedN.g);
vec3 secondNormal=normalize(vec3(hemi.x,-hemi.y,1.0-abs(hemi.x)-abs(hemi.y)));
mapN=normalize(mix(mapN,secondNormal,blendWeight));
mapN.xy *= normalScale;`))
            .replace('#include <roughnessmap_fragment>', ShaderChunk.roughnessmap_fragment +
              '\nroughnessFactor=mix(roughnessFactor,texture2D(layerNormalRoughness,vMapUv).b,blendWeight);');
        }
        if (occlusion) {
          shader.uniforms.layerAo = { value: occlusion };
          shader.fragmentShader = 'uniform sampler2D layerAo;\n' + shader.fragmentShader.replace('#include <aomap_fragment>',
            ShaderChunk.aomap_fragment.replace('texture2D( aoMap, vAoMapUv ).r',
              'mix(texture2D(aoMap,vAoMapUv).r,texture2D(layerAo,vMapUv).r,blendWeight)'));
        }
        shader.vertexShader = 'attribute vec4 _texcoord_4; varying float wrcWeight;\n' +
          shader.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>\nwrcWeight = _texcoord_4.r;');
        shader.fragmentShader = `varying float wrcWeight;
uniform sampler2D layerColor, layerMask;
uniform vec3 layerTint, borderTint;
uniform int layerMode;
uniform float layerSoftness, borderOffset, borderStrength, borderSoftness;
float layerBlend(float weight, float mask, float softness) {
  float lo=max(0.0,mask-softness), hi=min(1.0,mask+softness);
  return hi>lo ? smoothstep(lo,hi,weight) : step(mask,weight);
}
` + shader.fragmentShader.replace('#include <map_fragment>', `#include <map_fragment>
vec4 maskSample = texture2D(layerMask, vMapUv);
float threshold = layerMode == 3 ? maskSample.a : maskSample.g;
float blendWeight = layerBlend(wrcWeight,threshold,layerMode == 1 ? maskSample.r : layerSoftness);
if (layerMode > 1) {
  float edge = layerBlend(clamp(wrcWeight+borderOffset,0.0,1.0),threshold,borderSoftness);
  diffuseColor.rgb *= mix(vec3(1.0),borderTint,(1.0-abs(2.0*edge-1.0))*borderStrength);
}
diffuseColor.rgb = mix(diffuseColor.rgb,texture2D(layerColor,vMapUv).rgb*layerTint,blendWeight);`);
      };
      m.customProgramCacheKey = () => 'csgo-lightmapped-two-layer@2/' + Boolean(normalRoughness) + '/' + Boolean(occlusion);
      m.needsUpdate = true;
    }
  } catch (error) {
    release();
    if (!(error instanceof ReplaySceneError && error.reason === 'missing' && !foundManifest)) throw error;
  }
  return release;
}
