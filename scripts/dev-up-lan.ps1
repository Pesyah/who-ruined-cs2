[CmdletBinding()]
param(
  [ValidateRange(1, 65535)]
  [int]$ApiPort = 3000,
  [ValidateRange(1, 65535)]
  [int]$WebPort = 5173,
  [ValidateRange(1, 65535)]
  [int]$PostgresPort = 54329,
  [ValidateRange(1, 65535)]
  [int]$LanPort = 5173,
  [ValidatePattern('^[a-z0-9][a-z0-9_-]*$')]
  [string]$ProjectName = 'wrc-local-dev',
  [string]$LanAddress,
  [switch]$Profiles,
  [switch]$SkipStart,
  [switch]$WithoutProfiles,
  [switch]$WithoutAuth
)

$ErrorActionPreference = 'Stop'
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'LAN access requires an elevated PowerShell window (Run as administrator).'
}

function Test-PrivateIPv4([string]$Address) {
  $parsed = [Net.IPAddress]::Parse($Address)
  if ($parsed.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) { return $false }
  $bytes = $parsed.GetAddressBytes()
  return $bytes[0] -eq 10 `
    -or ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) `
    -or ($bytes[0] -eq 192 -and $bytes[1] -eq 168)
}

if ([string]::IsNullOrWhiteSpace($LanAddress)) {
  $candidates = @(
    Get-NetIPConfiguration |
      Where-Object { $_.NetAdapter.Status -eq 'Up' -and $_.IPv4DefaultGateway } |
      ForEach-Object { $_.IPv4Address.IPAddress } |
      Where-Object { $_ -and (Test-PrivateIPv4 $_) } |
      Select-Object -Unique
  )
  if ($candidates.Count -ne 1) {
    throw "Unable to choose one private LAN address. Pass -LanAddress explicitly. Candidates: $($candidates -join ', ')"
  }
  $LanAddress = $candidates[0]
}
if (-not (Test-PrivateIPv4 $LanAddress)) {
  throw "LAN address must be a private IPv4 address: $LanAddress"
}

$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$statePath = Join-Path $repo '_local-dev\lan-access.json'
$firewallRule = "Who Ruined CS2 LAN Web ($ProjectName)"

if (-not $SkipStart) {
  $start = @{
    ApiPort = $ApiPort
    WebPort = $WebPort
    PostgresPort = $PostgresPort
    ProjectName = $ProjectName
    WithoutProfiles = $WithoutProfiles
    WithoutAuth = $WithoutAuth
    LanAuthOrigin = $(if ($LanPort -eq 80) { "http://$LanAddress" } else { "http://${LanAddress}:$LanPort" })
  }
  if ($PSBoundParameters.ContainsKey('Profiles')) { $start.Profiles = $Profiles }
  & (Join-Path $PSScriptRoot 'dev-up.ps1') @start
}

try {
  $localResponse = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$WebPort" -TimeoutSec 10
  if ($localResponse.StatusCode -ne 200) { throw "Local web returned HTTP $($localResponse.StatusCode)" }
} catch {
  throw "Web is not available at http://127.0.0.1:$WebPort. Start the isolated stack first. $($_.Exception.Message)"
}

if (Test-Path -LiteralPath $statePath -PathType Leaf) {
  $previous = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
  & netsh interface portproxy delete v4tov4 `
    listenaddress=$($previous.lanAddress) listenport=$($previous.lanPort) | Out-Null
  Get-NetFirewallRule -DisplayName $previous.firewallRule -ErrorAction SilentlyContinue |
    Remove-NetFirewallRule -ErrorAction SilentlyContinue
}

& netsh interface portproxy add v4tov4 `
  listenaddress=$LanAddress listenport=$LanPort `
  connectaddress=127.0.0.1 connectport=$WebPort | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Unable to create the Windows portproxy rule.' }

try {
  New-NetFirewallRule `
    -DisplayName $firewallRule `
    -Direction Inbound `
    -Action Allow `
    -Protocol TCP `
    -LocalAddress $LanAddress `
    -LocalPort $LanPort `
    -RemoteAddress LocalSubnet `
    -Profile Any | Out-Null

  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $statePath) | Out-Null
  [ordered]@{
    projectName = $ProjectName
    lanAddress = $LanAddress
    lanPort = $LanPort
    webPort = $WebPort
    firewallRule = $firewallRule
  } | ConvertTo-Json | Set-Content -LiteralPath $statePath -Encoding utf8

  $lanResponse = Invoke-WebRequest -UseBasicParsing -Uri "http://${LanAddress}:$LanPort" -TimeoutSec 10
  if ($lanResponse.StatusCode -ne 200) { throw "LAN web returned HTTP $($lanResponse.StatusCode)" }
} catch {
  Get-NetFirewallRule -DisplayName $firewallRule -ErrorAction SilentlyContinue |
    Remove-NetFirewallRule -ErrorAction SilentlyContinue
  & netsh interface portproxy delete v4tov4 `
    listenaddress=$LanAddress listenport=$LanPort | Out-Null
  throw
}

Write-Host "LAN web: http://${LanAddress}:$LanPort"
Write-Host 'Only the Gateway port is exposed to LocalSubnet; the web and API use the same origin.'

