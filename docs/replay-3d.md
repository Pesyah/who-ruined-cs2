# Local 3D replay

The full match replay has a 2D and a 3D view. It starts in 2D. Selecting 3D
pauses the shared timeline and loads only the 3D code. The roster, round,
seek position, speed and event links use the same replay as 2D. The renderer
loads and verifies the local map files after you select them.

## Prepare a licensed map bundle

Use a Dust2 GLB that you have permission to reproduce for this use. The project
keeps map bundles outside Git, the web build, Docker images and API uploads.
Keep the files in a private directory on the device running the browser. Review
the [Source 2 Viewer format documentation](https://s2v.app/ValveResourceFormat/guides/exporting-maps.html)
when receiving an export from an authorized provider.

1. In a glTF-capable editor, prepare the authorized model as static geometry.
   Keep the playable mesh, collision-relevant surfaces and all walkable
   elevations. Preserve the export's scale, origin and orientation while
   joining static meshes by material or reducing texture sizes. Review the
   result in the editor before exporting a self-contained glTF 2.0 binary
   `.glb` in metres with embedded textures and without external decoders.
2. Record an immutable revision identifier and SHA-256. For example, in
   PowerShell use `(Get-FileHash -Algorithm SHA256 .\map.glb).Hash.ToLowerInvariant()`.
3. Use a known game point and its measured scene coordinates to solve the
   offset. Set the uniform scale from a measured distance and set the horizontal
   rotation from a known direction. For yaw offset `a` in radians and scale
   `s`, the preview uses `origin + s × (x cos(a) − y sin(a), z, −x sin(a) − y cos(a))`.
   Set the origin by subtracting the transformed game point from the measured
   scene point. The viewer has no offset between levels beyond this transform.
4. Record at least three reference points spanning the horizontal plane and
   at least two elevations. Check them against the asset and known recorded
   positions in the intended demo. Each transformed point must be within
   0.25 m of its measured scene point. Add the exact demo checksum only after
   verifying that its map revision matches the geometry. The viewer warns
   when the local revision has not been verified for the current demo.

The calibration JSON has the following shape. **These numbers are synthetic
calibration coordinates and do not describe Dust2.** Replace every illustrative
value before connecting an authorized asset.

```json
{
  "schemaVersion": "wrc-replay-3d-map@1",
  "map": "de_dust2",
  "revision": "example-only",
  "glbSha256": "0000000000000000000000000000000000000000000000000000000000000000",
  "calibration": { "scale": 0.02, "yawDegrees": 0, "origin": [0, 0, 0] },
  "checkpoints": [
    { "name": "Origin", "game": [0, 0, 0], "scene": [0, 0, 0] },
    { "name": "Horizontal", "game": [100, 0, 0], "scene": [2, 0, 0] },
    { "name": "Higher level", "game": [0, 100, 50], "scene": [0, 1, -2] }
  ],
  "verifiedDemoSha256": []
}
```

In the full replay on `http://127.0.0.1:5173` or HTTPS, choose **3D** and
select the GLB and JSON together. The files are read locally. Selecting 2D
disposes the WebGL renderer, textures and meshes. The file handles stay
available for another switch within the same match page. The 3D view supports
mouse orbit, pan and zoom, touch gestures and following the selected player.

## Rendering limits

Three.js and its GLB loader are isolated in the lazy viewer chunk. WebGL 2
renders on playback updates, camera changes and resizes, with a maximum
device-pixel ratio of 1.5. The loader accepts at most 96 MiB of GLB data, 2,000
estimated draw calls, 1.5 million triangles and 48 million decoded texture
pixels. These are rejection ceilings. Aim substantially lower for real maps
and measure the view using a representative browser and GPU.

Only confirmed 3D positions are drawn. A missing frame, player or height
cannot produce an interpolated position. Roster sides come from the matching
round in the stored match report and can change between rounds. Unknown sides
use a neutral marker. Pose, animation, weapon effects and POV are outside this
viewer.

The asset gate for acceptance is a licensed Dust2 GLB and measured checkpoints.
Until these are supplied, real-scene accuracy, asset size, GPU performance and
screenshots of Dust2 remain unverified. Synthetic calibration and GLB fixtures
cover the loader and transform independently of that gate.
