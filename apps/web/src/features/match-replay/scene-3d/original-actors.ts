import { AnimationMixer, Group, LoadingManager, Mesh, SkinnedMesh, type AnimationAction, type Object3D } from 'three';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { z } from 'zod';
import { maxManifestBytes, sha256, validateGlb } from './asset.js';
import { fetchResource, localMapPrefix } from './catalog.js';
import { resolveEquipment } from '../equipment-icons.js';

const root = localMapPrefix + 'actors/';
const catalogSchema = z.strictObject({
  schemaVersion: z.literal('wrc-replay-actors@1'),
  entries: z.partialRecord(z.enum(['ctm_sas', 'tm_phoenix', 'ak47', 'awp', 'glock', 'm4a1_silencer']), sha256),
});
const weaponCatalog = z.strictObject({
  schemaVersion: z.literal('wrc-replay-weapons@1'),
  entries: z.record(z.string().regex(/^[a-z0-9]{1,32}$/u), sha256),
});
type OriginalItem = keyof z.infer<typeof catalogSchema>['entries'];
type Actor = { name: OriginalItem; model: Object3D; socket: Object3D | undefined; mixer: AnimationMixer; action?: AnimationAction;
  weapon?: { name: string; model: Object3D } };
const originalWeapons = new Map<string, OriginalItem>([['ak47','ak47'], ['awp','awp'], ['glock18','glock'], ['m4a1s','m4a1_silencer']]);

function removeClone(model: Object3D) {
  model.removeFromParent();
  model.traverse(object => { if (object instanceof SkinnedMesh) object.skeleton.dispose(); });
}

export function originalActorLibrary(dispose: (roots: readonly Object3D[]) => void, refresh: () => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let catalog: Promise<z.infer<typeof catalogSchema>> | undefined;
  let equipmentCatalog: Promise<z.infer<typeof weaponCatalog>> | undefined;
  const assets = new Map<string, GLTF | null>();
  const instances = new Map<Object3D, Actor>();
  function load(name: string, original?: OriginalItem) {
    if (assets.has(name)) return assets.get(name);
    assets.set(name, null);
    let hash: Promise<string | undefined>;
    if (original) {
      catalog ??= fetchResource(root + 'catalog.json', maxManifestBytes, 'application/json', signal)
        .then(bytes => catalogSchema.parse(JSON.parse(new TextDecoder().decode(bytes))));
      hash = catalog.then(({entries}) => entries[original]);
    } else {
      equipmentCatalog ??= fetchResource(root + 'weapons.json', maxManifestBytes, 'application/json', signal)
        .then(bytes => weaponCatalog.parse(JSON.parse(new TextDecoder().decode(bytes))));
      hash = equipmentCatalog.then(({entries}) => Object.hasOwn(entries, name) ? entries[name] : undefined);
    }
    void hash.then(async digest => {
      if (!digest) return;
      const limit = 24 * 1024 ** 2;
      const bytes = await fetchResource(root + 'scene-' + digest + '.glb', limit, 'model/gltf-binary', signal);
      validateGlb(bytes, limit, true);
      const sha = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2, '0')).join('');
      if (sha !== digest) return;
      signal.throwIfAborted();
      const manager = new LoadingManager().setURLModifier(url => {
        if (!url.startsWith('blob:')) throw new Error('Expected embedded model resource.');
        return url;
      });
      const gltf = await new GLTFLoader(manager).parseAsync(bytes, '');
      if (signal.aborted) { dispose(gltf.scenes); return; }
      gltf.scene.traverse(node => { if (node instanceof Mesh) { node.castShadow = true; node.receiveShadow = true; } });
      assets.set(name, gltf);
      refresh();
    }).catch(() => { /* An optional model may be absent from older private bundles. */ });
    return null;
  }
  function release(host: Object3D) {
    const actor = instances.get(host);
    if (!actor) return;
    actor.mixer.stopAllAction();
    actor.mixer.uncacheRoot(actor.model);
    removeClone(actor.model);
    instances.delete(host);
  }
  return {
    show(host: Group, side: string | undefined, active: string | null, seconds: number, speed: number, turn: number, animate: boolean) {
      const name = side === 'CT' ? 'ctm_sas' : side === 'T' ? 'tm_phoenix' : null;
      let actor = instances.get(host);
      if (actor && actor.name !== name) { release(host); actor = undefined; }
      if (!name) return false;
      const gltf = load(name, name);
      if (!gltf) return false;
      if (!actor) {
        const model = clone(gltf.scene);
        // Original metre coordinates in a parent scaled to 72 Source units.
        model.scale.setScalar(1 / (.0254 * 72));
        host.add(model);
        actor = { name, model, mixer: new AnimationMixer(model), socket: model.getObjectByName('wpn') };
        instances.set(host, actor);
      }
      const equipment = active ? resolveEquipment(active) : undefined;
      const pose = equipment?.icon === 'knife' ? 'knife' :
        ['glock','silenced','pistol','deagle','revolver','tec9','taser'].includes(equipment?.icon ?? '') ? 'pistol' : 'rifle';
      const gait = !animate ? 'idle' : speed >= 150 ? 'run_n' : speed >= 8 ? 'walk_n' :
        Math.abs(turn) < 60 ? 'idle' : turn > 0 ? 'turn_left_45' : 'turn_right_45';
      const clip = gltf.animations.find(item => item.name === gait + '_' + pose) ?? gltf.animations.find(item => item.name === 'idle_' + pose);
      if (clip) {
        const action = actor.mixer.clipAction(clip);
        if (actor.action !== action) { actor.action?.stop(); action.reset().play(); actor.action = action; }
        action.time = animate ? seconds % clip.duration : 0;
        actor.mixer.update(0);
      }
      const weapon = equipment?.icon ? equipment.key : undefined;
      if (actor.weapon && actor.weapon.name !== weapon) { removeClone(actor.weapon.model); delete actor.weapon; }
      if (weapon && actor.socket && !actor.weapon) {
        const item = load(weapon, originalWeapons.get(weapon));
        if (item) {
          const model = clone(item.scene);
          const joint = model.getObjectByName('weapon');
          if (joint) {
            model.updateMatrixWorld(true);
            model.applyMatrix4(joint.matrixWorld.clone().invert());
            actor.socket.add(model);
            actor.weapon = { name: weapon, model };
          } else removeClone(model);
        }
      }
      actor.model.visible = true;
      return true;
    },
    hide(host: Group) { const actor = instances.get(host); if (actor) actor.model.visible = false; },
    dispose() {
      controller.abort();
      for (const host of instances.keys()) release(host);
      for (const gltf of assets.values()) if (gltf) dispose(gltf.scenes);
      assets.clear();
    },
  };
}
