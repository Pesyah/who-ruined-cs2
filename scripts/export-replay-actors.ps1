param(
  [Parameter(Mandatory)][string]$GameDirectory,
  [Parameter(Mandatory)][string]$PrivateDirectory,
  [Parameter(Mandatory)][string]$ViewerCli
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath $PrivateDirectory).Path
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$game = (Resolve-Path -LiteralPath $GameDirectory).Path
$cli = (Resolve-Path -LiteralPath $ViewerCli).Path
foreach ($protected in @($repo, $game)) {
  if ($root -eq $protected -or $root.StartsWith($protected + '\', [StringComparison]::OrdinalIgnoreCase) -or $protected.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Use an independent private output directory.' }
}
$clips = foreach ($pose in 'rifle','pistol','knife') {
  foreach ($gait in 'idle','walk_n','run_n','turn_left_45','turn_right_45') { $gait + '_' + $pose }
}
$source = Join-Path $root 'source'
$prepared = Join-Path $root 'prepared'
New-Item $prepared -ItemType Directory -Force | Out-Null
$registry = Get-Content -Raw -LiteralPath (Join-Path $repo 'apps/web/replay-tools/weapon-models.json') | ConvertFrom-Json
$weapons = @{}
foreach ($item in $registry.PSObject.Properties) { $weapons[$item.Name] = $item.Value }
foreach ($name in @('ctm_sas','tm_phoenix') + @($weapons.Keys)) {
  $agent = !$weapons.ContainsKey($name)
  if ($agent) {
    $dir = Join-Path $source "actors-world/$name"
    $resource = "agents/models/$name/$name.vmdl_c"
    $selection = @('--gltf_mesh_list','thirdperson_body,thirdperson_default_gloves','--gltf_animation_list',($clips -join ','))
  } else {
    $dir = Join-Path $source "weapons/$name"
    $resource = 'weapons/models/' + $weapons[$name] + '.vmdl_c'
    $selection = @('--gltf_mesh_list','body_hd')
  }
  $gltf = Join-Path $dir "$name.gltf"
  if (Test-Path -LiteralPath $gltf) { continue }
  if ((Test-Path -LiteralPath $dir) -and (Get-ChildItem -LiteralPath $dir -Force | Select-Object -First 1)) { throw "Incomplete export in $dir" }
  New-Item $dir -ItemType Directory -Force | Out-Null
  & $cli -i (Join-Path $game 'pak01_dir.vpk') -f $resource -o $gltf --gltf_export_format gltf --gltf_textures_adapt @selection -q
  if ($LASTEXITCODE -ne 0) { throw "Export failed for $name" }
}
& (Join-Path $repo 'node_modules/.bin/tsx.cmd') (Join-Path $repo 'apps/web/replay-tools/prepare-actors.ts') $source $prepared actors-world
if ($LASTEXITCODE -ne 0) { throw 'Actor preparation failed.' }
