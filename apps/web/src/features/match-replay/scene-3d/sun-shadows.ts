import { Box3, DirectionalLight, Mesh, Scene, Vector3, type Object3D } from 'three';

/** A bounded pass around the observed player, oriented by the original exported sun. */
export function localSunShadows(scene: Scene, map: Object3D, height: number) {
  let exported: DirectionalLight | undefined;
  map.traverse(node => { if (!exported && node instanceof DirectionalLight && node.visible) exported = node; });
  const source = exported;
  if (!source) return;
  const direction = source.getWorldPosition(new Vector3()).sub(source.target.getWorldPosition(new Vector3()));
  if (!direction.lengthSq()) return;
  direction.normalize();
  const sun = new DirectionalLight(source.color, source.intensity);
  source.visible = false;
  const radius = height * 9;
  const camera = sun.shadow.camera;
  camera.left = camera.bottom = -radius;
  camera.right = camera.top = radius;
  camera.near = height * .1;
  camera.far = radius * 5;
  camera.updateProjectionMatrix();
  sun.castShadow = true;
  sun.shadow.autoUpdate = false;
  sun.shadow.mapSize.set(1024,1024);
  sun.shadow.normalBias = height * .012;
  const meshes: { mesh: Mesh; bounds: Box3 }[] = [];
  map.traverseVisible(node => {
    if (node instanceof Mesh) {
      node.receiveShadow = true;
      meshes.push({ mesh:node, bounds:new Box3().setFromObject(node) });
    }
  });
  const last = new Vector3(Infinity,0,0);
  scene.add(sun,sun.target);
  return {
    follow(point: Vector3) {
      if (last.distanceToSquared(point) < height * height) return;
      last.copy(point);
      sun.shadow.needsUpdate = true;
      sun.position.copy(point).addScaledVector(direction,radius*2);
      sun.target.position.copy(point);
      for (const {mesh,bounds} of meshes) mesh.castShadow = bounds.distanceToPoint(point) <= radius*2;
    },
    invalidate() { sun.shadow.needsUpdate = true; },
    dispose() { source.visible = true; sun.dispose(); sun.removeFromParent(); sun.target.removeFromParent(); },
  };
}
