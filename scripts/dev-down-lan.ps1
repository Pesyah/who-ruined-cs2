[CmdletBinding()]
param(
  [ValidatePattern('^[a-z0-9][a-z0-9_-]*$')]
  [string]$ProjectName = 'wrc-local-dev',
  [switch]$KeepStackRunning
)

$ErrorActionPreference = 'Stop'
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Removing LAN access requires an elevated PowerShell window (Run as administrator).'
}

$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$statePath = Join-Path $repo '_local-dev\lan-access.json'

if (Test-Path -LiteralPath $statePath -PathType Leaf) {
  $state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
  & netsh interface portproxy delete v4tov4 `
    listenaddress=$($state.lanAddress) listenport=$($state.lanPort) | Out-Null
  Get-NetFirewallRule -DisplayName $state.firewallRule -ErrorAction SilentlyContinue |
    Remove-NetFirewallRule -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $statePath -Force
  Write-Host "Closed LAN access at http://$($state.lanAddress):$($state.lanPort)"
} else {
  Write-Host 'No saved Who Ruined CS2 LAN access rule was found.'
}

if (-not $KeepStackRunning) {
  & (Join-Path $PSScriptRoot 'dev-down.ps1') -ProjectName $ProjectName
}

