import { localSunShadows } from './sun-shadows.js';
import { originalActorLibrary } from './original-actors.js';
import {
  ACESFilmicToneMapping, Box3, BufferGeometry, Color, HemisphereLight,
  Light, Line, Mesh, Vector2,
  Scene, SkinnedMesh, Texture, Vector3, WebGLRenderer, type Material, type Object3D, type Skeleton,
} from 'three';
import type { ReplayMetadata } from '@who-ruined/contracts';
import type { PresentedReplayState } from '../geometry.js';
import { exportedSceneBudget, ReplaySceneError, sceneBudget, sourceAim, sourcePosition, type MapCalibration, type ScenePoint } from './asset.js';
import { createSpectatorCamera, type CameraMode, type CameraTarget } from './spectator-camera.js';
import { createReplayActors, type ActorMotion } from './replay-actors.js';
import { createReplayEffects, type SceneEvidence } from './replay-effects.js';

export function disposeSceneAssets(roots: readonly Object3D[]): void {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const images = new Set<ImageBitmap>();
  const skeletons = new Set<Skeleton>();
  for (const root of roots) root.traverse(object => {
    if (object instanceof SkinnedMesh) skeletons.add(object.skeleton);
    if (!(object instanceof Mesh || object instanceof Line)) return;
    geometries.add(object.geometry);
    for (const material of [object.material].flat()) materials.add(material);
  });
  for (const material of materials) {
    for (const value of Object.values(material)) if (value instanceof Texture) textures.add(value);
    material.dispose();
  }
  for (const texture of textures) {
    if (typeof ImageBitmap !== 'undefined' && texture.image instanceof ImageBitmap) images.add(texture.image);
    texture.dispose();
  }
  for (const geometry of geometries) geometry.dispose();
  for (const image of images) image.close();
  for (const skeleton of skeletons) skeleton.dispose();
}

export function validateSceneBudget(model: Object3D, imported = false): void {
  const budget = imported ? exportedSceneBudget : sceneBudget;
  let drawCalls = 0;
  let triangles = 0;
  const textures = new Set<Texture>();
  model.traverse(object => {
    if (!(object instanceof Mesh)) return;
    const instances = 'count' in object && typeof object.count === 'number' ? object.count : 1;
    drawCalls += Math.max(1, object.geometry.groups.length);
    triangles += instances * ((object.geometry.index?.count ?? object.geometry.getAttribute('position')?.count ?? 0) / 3);
    for (const material of [object.material].flat()) {
      for (const value of Object.values(material)) if (value instanceof Texture) textures.add(value);
    }
  });
  let pixels = 0;
  for (const texture of textures) {
    const image: unknown = texture.image;
    if (!image || typeof image !== 'object' || !('width' in image) || !('height' in image)) throw new ReplaySceneError('bundle');
    const { width, height } = image;
    if (typeof width !== 'number' || typeof height !== 'number' || !Number.isInteger(width) || !Number.isInteger(height)
      || width < 1 || height < 1 || width > budget.textureSide || height > budget.textureSide) throw new ReplaySceneError('bundle');
    pixels += width * height;
  }
  if (drawCalls < 1 || drawCalls > budget.drawCalls || triangles > budget.triangles
    || pixels > budget.texturePixels) throw new ReplaySceneError('bundle');
}

export function createReplayRenderer(host: HTMLDivElement, model: Object3D, transform: MapCalibration,
  players: ReplayMetadata['players'], onContextLoss: () => void, onSelect: (id: string) => void, imported = false, highQuality = false,
  sky: Texture | null = null, radar: ReplayMetadata['calibration'] = null) {
  const bounds = new Box3().setFromObject(model);
  const center = bounds.getCenter(new Vector3());
  const extent = bounds.getSize(new Vector3()).length();
  if (bounds.isEmpty() || !Number.isFinite(extent) || extent <= 0 || extent > 10_000) throw new ReplaySceneError('bundle');

  let renderer: WebGLRenderer;
  try { renderer = new WebGLRenderer({ antialias: true, powerPreference: highQuality ? 'high-performance' : 'low-power' }); }
  catch { throw new ReplaySceneError('context'); }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, highQuality ? 2 : imported ? 1 : 1.5));
  if (highQuality) {
    const anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    model.traverse(object => {
      if (!(object instanceof Mesh)) return;
      for (const material of [object.material].flat()) {
        for (const value of Object.values(material)) if (value instanceof Texture) value.anisotropy = anisotropy;
      }
    });
  }
  if (imported) {
    renderer.toneMapping = ACESFilmicToneMapping;
    // The exported sun uses Source exposure values. Keep its direction while
    // limiting the intensity to the replay viewer's lighting range.
    model.traverse(object => { if (object instanceof Light) object.intensity = Math.min(object.intensity, 2); });
  }
  const canvas = renderer.domElement;
  canvas.tabIndex = 0;
  host.append(canvas);
  const scene = new Scene();
  scene.background = sky ?? new Color(0x171519);
  // An imported scene already carries the sun tint. Keep the substitute for
  // missing light probes neutral so it does not tint the exported albedo twice.
  const ambient = imported ? new HemisphereLight(0xffffff, 0x939393, 1.9)
    : new HemisphereLight(0xffefd9, 0x8c8f99, 2.2);
  scene.add(model, ambient);

  let repaintActors: (() => void) | undefined;
  const originals = originalActorLibrary(disposeSceneAssets, () => { repaintActors?.(); shadows?.invalidate(); draw(); });
  const actors = createReplayActors(players, transform, originals);
  const shadows = highQuality && imported ? localSunShadows(scene, model, actors.height) : undefined;
  renderer.shadowMap.enabled = Boolean(shadows);
  shadows?.follow(center);
  let shadowTick = -Infinity;
  let shadowPlayer = -1;
  let shadowMode: CameraMode | undefined;
  const effects = createReplayEffects(actors.height);
  scene.add(actors.root, effects.root);
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let animation = 0;
  let lost = false;
  let disposed = false;
  const overview = radar ? {
    center: new Vector3(...sourcePosition(radar.posX + radar.imageWidth * radar.scale / 2,
      radar.posY - radar.imageHeight * radar.scale / 2, 0, transform)),
    width: Math.max(radar.imageWidth, radar.imageHeight) * radar.scale * transform.scale,
  } : undefined;
  const camera = createSpectatorCamera(canvas, model, center, extent, actors.height, draw, overview);
  let pointerStart: { id: number; x: number; y: number } | null = null;
  const pointerDown = (event: PointerEvent) => {
    pointerStart = event.button === 0 ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null;
    if (event.pointerType === 'mouse') canvas.focus({ preventScroll: true });
  };
  const pointerUp = (event: PointerEvent) => {
    const start = pointerStart;
    pointerStart = null;
    if (!start || start.id !== event.pointerId || Math.hypot(start.x - event.clientX, start.y - event.clientY) > 5) return;
    const rect = canvas.getBoundingClientRect();
    const pointer = new Vector2((event.clientX - rect.left) / rect.width * 2 - 1, 1 - (event.clientY - rect.top) / rect.height * 2);
    const id = actors.playerId(camera.pick(pointer, actors.root.children));
    if (id) onSelect(id);
  };
  const pointerCancel = () => { pointerStart = null; };
  canvas.addEventListener('pointerdown', pointerDown);
  canvas.addEventListener('pointerup', pointerUp);
  canvas.addEventListener('pointercancel', pointerCancel);

  function draw() {
    if (animation || disposed || lost) return;
    animation = requestAnimationFrame(now => {
      animation = 0;
      try { renderer.render(scene, camera.draw(now)); }
      catch { reportLoss(); }
    });
  }
  function reportLoss() {
    if (lost || disposed) return;
    lost = true;
    cancelAnimationFrame(animation);
    onContextLoss();
  }
  const contextLoss = (event: Event) => { event.preventDefault(); reportLoss(); };
  canvas.addEventListener('webglcontextlost', contextLoss);
  const observer = new ResizeObserver(() => {
    const width = host.clientWidth;
    const height = host.clientHeight;
    if (width <= 0 || height <= 0 || lost) return;
    renderer.setSize(width, height, false);
    camera.resize(width / height);
    draw();
  });
  observer.observe(host);

  return {
    transform,
    update(frame: {
      states: readonly PresentedReplayState[];
      measuredAim?: PresentedReplayState;
      selectedIndex: number;
      sideByTeam: Readonly<Record<string, string | undefined>> | undefined;
      mode: CameraMode;
      motion: ReadonlyMap<number, ActorMotion>;
      loadouts: ReadonlyMap<number, string | null>;
      tick: number;
      playing: boolean;
      tickRate: number;
      evidence: SceneEvidence;
      showTactical: boolean;
      freeSpeed: number;
      fov: number;
      cut: boolean;
    }): void {
      const { states, measuredAim, selectedIndex, sideByTeam, mode, motion, loadouts, tick, tickRate, evidence,
        showTactical, freeSpeed, fov, cut } = frame;
      const selectedId = players[selectedIndex]?.id ?? null;
      const selected = states.find(state => state.playerIndex === selectedIndex);
      let target: CameraTarget | null = null;
      if (selectedId && selected && selected.x !== null && selected.y !== null && selected.z !== null) {
        const { yaw, pitch } = measuredAim ?? selected;
        const aim = yaw !== null && pitch !== null && (mode !== 'pov' || measuredAim?.alive)
          ? new Vector3(...sourceAim(yaw, pitch, transform.yawDegrees)) : null;
        target = { id: selectedId, alive: selected.alive, aim, position: new Vector3(...sourcePosition(selected.x, selected.y, selected.z, transform)) };
      }
      if (target) shadows?.follow(target.position);
      // Reuse the last shadow pass during camera-only draws. Seeking or pausing
      // settles on the exact pose; playback samples shadows separately from motion.
      if (shadows && (cut || selectedIndex !== shadowPlayer || mode !== shadowMode ||
        (frame.playing ? Math.abs(tick - shadowTick) >= tickRate / 12 : tick !== shadowTick))) {
        shadows.invalidate();
        shadowTick = tick;
        shadowPlayer = selectedIndex;
        shadowMode = mode;
      }
      repaintActors = () => actors.update(states, sideByTeam, selectedId, mode === 'pov' && !!target?.alive && !!target.aim, motion, tick / tickRate, reduceMotion.matches, loadouts);
      repaintActors();
      effects.update(evidence, tick, tickRate, showTactical, reduceMotion.matches);
      camera.observe(mode, target, freeSpeed, fov, cut);
    },
    overview: camera.overview,
    focus(point: ScenePoint) { camera.aimAt(new Vector3(...point)); },
    dispose(): void {
      disposed = true;
      cancelAnimationFrame(animation);
      observer.disconnect();
      camera.dispose();
      canvas.removeEventListener('webglcontextlost', contextLoss);
      canvas.removeEventListener('pointerdown', pointerDown);
      canvas.removeEventListener('pointerup', pointerUp);
      canvas.removeEventListener('pointercancel', pointerCancel);
      originals.dispose();
      actors.dispose();
      shadows?.dispose();
      effects.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
