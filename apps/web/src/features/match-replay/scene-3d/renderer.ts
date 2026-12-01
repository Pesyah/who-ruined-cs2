import {
  Box3, BufferGeometry, CapsuleGeometry, Color, DoubleSide, Float32BufferAttribute, Group, HemisphereLight,
  Line, LineBasicMaterial, Mesh, MeshStandardMaterial, PerspectiveCamera, RingGeometry,
  Scene, Texture, Vector3, WebGLRenderer, type Material, type Object3D,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { ReplayMetadata } from '@who-ruined/contracts';
import type { PresentedReplayState } from '../geometry.js';
import { ReplaySceneError, sourceAim, sourcePosition, type MapCalibration } from './asset.js';

const directionAxis = new Vector3(0, 0, 1);
const sideColors = { T: 0xf08a59, CT: 0x7ccafa, unknown: 0xb7afaa };

export function disposeSceneAssets(roots: readonly Object3D[]): void {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const images = new Set<ImageBitmap>();
  for (const root of roots) root.traverse(object => {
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
}

export function validateSceneBudget(model: Object3D): void {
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
      || width < 1 || height < 1 || width > 4096 || height > 4096) throw new ReplaySceneError('bundle');
    pixels += width * height;
  }
  if (drawCalls < 1 || drawCalls > 2_000 || triangles > 1_500_000 || pixels > 48_000_000) throw new ReplaySceneError('bundle');
}

export function createReplayRenderer(host: HTMLDivElement, model: Object3D, transform: MapCalibration,
  players: ReplayMetadata['players'], onContextLoss: () => void) {
  const bounds = new Box3().setFromObject(model);
  const center = bounds.getCenter(new Vector3());
  const extent = bounds.getSize(new Vector3()).length();
  if (bounds.isEmpty() || !Number.isFinite(extent) || extent <= 0 || extent > 10_000) throw new ReplaySceneError('bundle');

  let renderer: WebGLRenderer;
  try { renderer = new WebGLRenderer({ antialias: true, powerPreference: 'low-power' }); }
  catch { throw new ReplaySceneError('context'); }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  const canvas = renderer.domElement;
  canvas.setAttribute('aria-hidden', 'true');
  host.append(canvas);
  const scene = new Scene();
  scene.background = new Color(0x171519);
  scene.add(model, new HemisphereLight(0xffefd9, 0x8c8f99, 2.2));

  const camera = new PerspectiveCamera(50, 1, Math.max(.005, extent / 10_000), extent * 6);
  const controls = new OrbitControls(camera, canvas);
  controls.minDistance = Math.max(.05, extent / 600);
  controls.maxDistance = extent * 2.8;
  controls.maxPolarAngle = Math.PI * .82;
  controls.cursor.copy(center);
  controls.maxTargetRadius = extent;

  const stature = transform.scale * 72;
  const markers = new Group();
  scene.add(markers);
  const bodyGeometry = new CapsuleGeometry(stature * .18, stature * .62, 4, 8);
  const headingGeometry = new BufferGeometry().setAttribute('position',
    new Float32BufferAttribute([0, 0, 0, 0, 0, stature * 1.2], 3));
  const ringGeometry = new RingGeometry(stature * .19, stature * .23, 16).rotateX(-Math.PI / 2);
  const markerMaterials = (color: number) => ({
    alive: new MeshStandardMaterial({ color }),
    dead: new MeshStandardMaterial({ color: new Color(color).multiplyScalar(.38) }),
  });
  const material = { CT: markerMaterials(sideColors.CT), T: markerMaterials(sideColors.T), unknown: markerMaterials(sideColors.unknown) };
  const aimMaterial = new LineBasicMaterial({ color: 0xfff3d9 });
  const selectionMaterial = new MeshStandardMaterial({ color: 0xffe6af, emissive: 0x695438, side: DoubleSide });
  const markerByIndex = players.map(() => {
    const group = new Group();
    group.visible = false;
    const body = new Mesh(bodyGeometry, material.unknown.alive);
    const heading = new Line(headingGeometry, aimMaterial);
    const selected = new Mesh(ringGeometry, selectionMaterial);
    heading.position.y = stature * .78;
    selected.position.y = stature * .025;
    group.add(body, heading, selected);
    markers.add(group);
    return { group, body, heading, selected };
  });

  let animation = 0;
  let lost = false;
  let disposed = false;
  let followingId: string | null = null;
  const followTarget = new Vector3();
  const followDelta = new Vector3();
  const cameraOffset = new Vector3();
  const aim = new Vector3();
  function draw() {
    if (animation || disposed || lost) return;
    animation = requestAnimationFrame(() => {
      animation = 0;
      try { renderer.render(scene, camera); }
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
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    draw();
  });
  observer.observe(host);
  controls.addEventListener('change', draw);

  function overview() {
    followingId = null;
    controls.enablePan = true;
    controls.target.copy(center);
    camera.position.copy(center).addScaledVector(new Vector3(.65, .60, .65), extent);
    controls.update();
    draw();
  }
  overview();

  return {
    update(states: readonly PresentedReplayState[], sideByTeam: Readonly<Record<string, string | undefined>> | undefined,
      selectedId: string | null, follow: boolean): void {
      let target: Vector3 | null = null;
      for (const marker of markerByIndex) marker.group.visible = false;
      for (const { playerIndex, x, y, z, yaw, pitch, alive } of states) {
        const marker = markerByIndex[playerIndex];
        const player = players[playerIndex];
        if (!marker || !player || x === null || y === null || z === null) continue;
        const side = sideByTeam?.[player.teamId];
        const selected = player.id === selectedId;
        marker.group.position.set(...sourcePosition(x, y, z, transform));
        marker.group.visible = true;
        marker.body.material = material[side === 'CT' || side === 'T' ? side : 'unknown'][alive ? 'alive' : 'dead'];
        marker.body.scale.set(1, alive ? 1 : .16, 1);
        marker.body.position.y = stature * (alive ? .5 : .08);
        marker.selected.visible = selected;
        marker.heading.visible = alive && yaw !== null && pitch !== null;
        if (alive && yaw !== null && pitch !== null) marker.heading.quaternion.setFromUnitVectors(directionAxis, aim.set(...sourceAim(yaw, pitch, transform.yawDegrees)));
        if (selected) target = marker.group.position;
      }

      controls.enablePan = !follow || !selectedId;
      if (!follow || !selectedId) followingId = null;
      else if (target) {
        followTarget.copy(target);
        followTarget.y += stature * .65;
        if (followingId !== selectedId) {
          cameraOffset.copy(camera.position).sub(controls.target).setLength(stature * 4.5);
          camera.position.copy(followTarget).add(cameraOffset);
          followingId = selectedId;
        } else {
          followDelta.copy(followTarget).sub(controls.target);
          camera.position.add(followDelta);
        }
        controls.target.copy(followTarget);
        controls.update();
      }
      draw();
    },
    overview,
    dispose(): void {
      disposed = true;
      cancelAnimationFrame(animation);
      observer.disconnect();
      controls.removeEventListener('change', draw);
      controls.dispose();
      canvas.removeEventListener('webglcontextlost', contextLoss);
      bodyGeometry.dispose();
      headingGeometry.dispose();
      ringGeometry.dispose();
      for (const entry of Object.values(material)) { entry.alive.dispose(); entry.dead.dispose(); }
      aimMaterial.dispose();
      selectionMaterial.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
