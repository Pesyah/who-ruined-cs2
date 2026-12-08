[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$GameDirectory,
  [Parameter(Mandatory)][string]$PrivateDirectory,
  [Parameter(Mandatory)][string]$ViewerCli,
  [Parameter(Mandatory)][string[]]$Maps
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$cli = (Resolve-Path -LiteralPath $ViewerCli).Path
$game = (Resolve-Path -LiteralPath $GameDirectory).Path
$destination = (Resolve-Path -LiteralPath $PrivateDirectory).Path
foreach ($protected in @($repo, $game)) {
  if ($destination -eq $protected -or $destination.StartsWith($protected + '\', [StringComparison]::OrdinalIgnoreCase) -or $protected.StartsWith($destination + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Select an existing private output directory outside the workspace and game installation.'
  }
}
$cliHash = (Get-FileHash -LiteralPath $cli).Hash.ToLowerInvariant()
$source = Join-Path $destination 'source'
$prepared = Join-Path $destination 'prepared'
$logs = Join-Path $destination 'logs'
foreach ($folder in @($source, $prepared, $logs)) { New-Item -ItemType Directory -Force $folder | Out-Null }
foreach ($map in $Maps) {
  if ($map -notmatch '^(de|ar|cs)_[a-z0-9_]+$') { throw "Invalid map name: $map" }
  $archive = Join-Path $game "maps/$map.vpk"
  $archiveHash = (Get-FileHash -LiteralPath $archive).Hash.ToLowerInvariant()
  $output = Join-Path $source $map
  $gltf = Join-Path $output "$map.gltf"
  $receipt = Join-Path $output '.export-info.json'
  if (Test-Path -LiteralPath $receipt) {
    $previous = Get-Content -Raw -LiteralPath $receipt | ConvertFrom-Json
    if ($previous.vpkSha256 -ne $archiveHash -or $previous.cliSha256 -ne $cliHash -or $previous.gltfBytes -ne (Get-Item -LiteralPath $gltf).Length) {
      throw 'The existing export belongs to another revision. Select a fresh private destination.'
    }
  } else {
    if ((Test-Path -LiteralPath $output) -and (Get-ChildItem -LiteralPath $output -Force | Select-Object -First 1)) {
      throw 'An incomplete export exists. Select a fresh private destination.'
    }
    New-Item -ItemType Directory -Force $output | Out-Null
    $log = Join-Path $logs "$map-export.log"
    $ErrorActionPreference = 'Continue'
    & $cli -i $archive -f "maps/$map.vmap_c" -o $gltf --gltf_export_format gltf --gltf_export_materials --gltf_textures_adapt *> $log
    $ErrorActionPreference = 'Stop'
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $gltf)) { throw "Export failed: $log" }
    $metadata = @{map=$map; gltfFile="$map.gltf"; gltfBytes=(Get-Item -LiteralPath $gltf).Length; vpkSha256=$archiveHash; cliSha256=$cliHash; status='RAW_EXPORT_UNCALIBRATED'}
    [IO.File]::WriteAllText($receipt, ($metadata | ConvertTo-Json))
  }
  foreach ($profile in @('performance','high')) {
    $log = Join-Path $logs "$map-$profile.log"
    $ErrorActionPreference = 'Continue'
    & (Join-Path $repo 'node_modules/.bin/tsx.cmd') (Join-Path $repo 'apps/web/replay-tools/cli.ts') --exports $source --cache $prepared --map $map --profile $profile *> $log
    $ErrorActionPreference = 'Stop'
    if ($LASTEXITCODE -ne 0) { throw "Preparation failed: $log" }
    Write-Output "$map / $profile"
  }
  & (Join-Path $repo 'node_modules/.bin/tsx.cmd') (Join-Path $repo 'apps/web/replay-tools/prepare-layers.ts') $game $cli $destination $map
  if ($LASTEXITCODE -ne 0) { throw "Layer preparation failed for $map" }
  & (Join-Path $repo 'node_modules/.bin/tsx.cmd') (Join-Path $repo 'apps/web/replay-tools/prepare-sky.ts') $game $cli $destination $map
  if ($LASTEXITCODE -ne 0) { throw "Sky preparation failed for $map" }
}
