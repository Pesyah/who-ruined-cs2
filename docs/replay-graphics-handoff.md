# Private replay graphics and UI handoff

The full match viewer and its embedded 2D view use the metadata and round endpoints under `/api/v1/matches/:id/replay`. The match report supplies events, roster IDs and round-specific sides. The worker publishes immutable coordinates, loadouts and projectile samples. The API verifies the round hash and projects the feed and effect windows from the bound canonical history.

`MatchReplay.tsx` owns the timeline, selected player and tick evidence. Both HUDs receive the same player states, HP, inventory and active item. World rendering also needs a measured Z coordinate. A selected player can drive floor selection, and a manual floor selection pins the view. A confirmed victim state can update between samples even without an attributed killer. Recovered events remain visible. Missing HP and missing equipment remain unknown.

New passes write a single `replay-visuals@2` sample supplement. The API can read older @1 and @2 supplements and show canonical effects from matches with neither file. See [format and binding details](replay-maps.md#http-and-artifact-compatibility).

REPLAY-GFX-OPTIMIZATION-01 owns effect rendering budgets, atmosphere and particle performance, model and equipment detail, and measuring frame times on real maps. Those concerns are independent of the canonical events and replay bindings described here.

## Preparing an external bundle on Windows

Use a private working directory outside the repository and a licensed Steam installation. Install the repository dependencies first. The map and character export commands use Source 2 Viewer CLI 21.2. The following PowerShell variables receive paths chosen by the operator.

~~~powershell
$game = Read-Host 'CS2 game/csgo directory'
$private = Read-Host 'Private bundle directory'
$viewer = Read-Host 'Source2Viewer-CLI.exe'
$maps = 'de_dust2','de_cbble','de_nuke'
.\scripts\export-replay-maps.ps1 -GameDirectory $game -PrivateDirectory $private -ViewerCli $viewer -Maps $maps
.\scripts\export-replay-actors.ps1 -GameDirectory $game -PrivateDirectory $private -ViewerCli $viewer
~~~

`source` holds the original glTF exports. A source receipt binds the map export to its VPK and CLI. Use a new private root after a game update and retain the old root for older recordings. `prepared` contains the transferable runtime files. The content-addressed binaries and PNGs have relative names. Exact demo bindings win over previews in either quality profile. The installer cannot infer which game build produced an old demo from its map name.

Private Pool Day additionally uses the original overview and the original single-level radar from its VPK. After creating the directory, run the following in the same shell.

~~~powershell
$radar = Join-Path $private 'source/radar/ar_pool_day'
New-Item $radar -ItemType Directory -Force | Out-Null
& $viewer -i (Join-Path $game 'maps/ar_pool_day.vpk') -f 'resource/overviews/ar_pool_day.txt,panorama/images/overheadmaps/ar_pool_day_radar_tga.vtex_c' -d -o $radar
.\node_modules\.bin\tsx.cmd apps/web/replay-tools/prepare-radars.ts $private
~~~

## Connecting an existing pack

Copy the **prepared directory** through an authorized private channel. On the receiving machine set the first variable for the local asset source. Set the second for Core API when using private radars and restart that API. The public catalogue continues to work independently. Web and Core can run on different machines if the operator provides the matching catalogue and image URLs to each.

~~~powershell
$prepared = Read-Host 'Prepared directory'
$env:WRC_REPLAY_3D_CACHE = $prepared
$env:WRC_PRIVATE_RADAR_CATALOG = Join-Path $prepared 'private-radars.json'
npm.cmd run replay:maps:serve
~~~

Run native Web in a second terminal with `WRC_REPLAY_3D_SOURCE=http://127.0.0.1:5186`. The Vite proxy supports the versioned private radar URL as well as local 3D assets. The private source requires loopback and same-origin browser requests. Production distribution of game content requires a separately authorized delivery setup. A demo, database, Steam account and original VPKs are unnecessary for receiving the prepared files.

After copying the trusted pack, verify every file against the supplied manifest from PowerShell:

~~~powershell
Push-Location -LiteralPath $prepared
try {
  foreach ($line in Get-Content -LiteralPath SHA256SUMS) {
    if ($line -notmatch '^([0-9a-f]{64})  (.+)$') { throw 'Invalid checksum entry' }
    $expected, $file = $Matches[1], $Matches[2]
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256 -ErrorAction Stop).Hash -ne $expected) {
      throw "Checksum mismatch for $file"
    }
  }
} finally { Pop-Location }
~~~

## Rendering

- Performance targets a 256 px maximum texture side. High allocates the decoded texture budget across distinct source images, allows anisotropic filtering and up to 2× device pixel ratio. Content and transfer budgets can reduce the effective texture size. Both profiles preserve sampled coordinates and map geometry.
- For supported two-layer `csgo_lightmappedgeneric` materials the preparer reads original secondary colour, normal/roughness, ambient occlusion and blend modulation. The renderer uses the authored fourth texture-coordinate attribute as a blend weight, original mask channels, softness and border parameters. Materials requiring additional UV transforms or different shaders retain their exported glTF representation. The ordinary glTF light and original material parameters come from the selected map. [Source 2 Viewer shader](https://github.com/ValveResourceFormat/ValveResourceFormat/blob/21.2/Renderer/Shaders/csgo/csgo_lightmappedgeneric.frag.slang)
- Both profiles can display the world's original HDR sky. The preparer reads the active global `env_sky` and its material, transforms the latlong panorama into map coordinates, applies exposure and tint, and publishes up to 1024 × 512 linear RGBA16F texels. The map source digest binds the sky manifest and the viewer verifies its binary digest. Ambiguous selections and unsupported sources retain the plain background. Set `WRC_SKY_EXPORT_DIR` to an existing independent private directory to store large intermediate files on another disk. [Sky shader](https://github.com/ValveResourceFormat/ValveResourceFormat/blob/21.2/Renderer/Shaders/core/sky.frag.slang) · [Cubemap layout](https://github.com/ValveResourceFormat/ValveResourceFormat/blob/21.2/ValveResourceFormat/IO/Extract/TextureExtract.cs)
- High uses the exported sun direction and a local 1024 px shadow pass near the observed player. Camera-only redraws reuse that pass. Moving the shadow region, seeking, pausing and loading a model refresh the shadows. Baked indirect illumination, probes, detailed effect volumes, decals and CS2 post-processing remain visually approximate. Reduced motion also holds the smoke and flame texture animation.
- The private actor catalogue supplies SAS, Phoenix and four base weapon models. The optional `actors/weapons.json` supplies 30 more original world models across pistols, rifles, SMGs, shotguns, machine guns and the Zeus. Existing packs continue using the base catalogue. The preparation list lives in `apps/web/replay-tools/weapon-models.json`. The renderer verifies each GLB on demand. Each player gets an independent skeleton and animation mixer. The authored weapon joint follows the current loadout. Gait and turning select original world clips from observed motion. Death uses a schematic fallen pose. Unknown sides retain neutral markers.
- Camera collision queries index dense static geometry on first contact. The spatial index uses indirect triangle ordering and is discarded on scene release. The overview frames the calibrated radar footprint and uses the median mesh elevation inside it. Remote scenery and the lower storeys of towers stay in the scene. The full bounds remain available for clipping and free navigation. POV and picking retain their original collision semantics.

## UI and verification

The selected analytics design uses a profile outcome distribution, accessible roster selection, adaptive radar axis details, classic radar details and a selected-match readout on the trend chart. The existing landing background, route structure, map covers, analytics calculations and localization registry remain in use.

Local review evidence is under `artifacts/ui-gfx-overhaul/`. The `before`, `analysis` and `broadcast` folders contain synthetic UI comparisons. The route audit covers 19 screens or states at four widths and includes RTL, keyboard and reduced motion. The `real-gpu-*.json` results and corresponding replay screenshots use saved HTTP responses from two disposable real-demo analyses. These are separate from synthetic fixtures. The per-map matrix and file hashes travel with the private pack. Historical compatibility requires a matching recording and independent calibration measurements.
