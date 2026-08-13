# Offline VSIX packer (no vsce / npm / network needed).
# Usage:  powershell -ExecutionPolicy Bypass -File .\pack.ps1
# Output: .\dsh-vscode-chat-<version>.vsix
# NOTE: this file is intentionally ASCII-only so it works under any
# code page / PowerShell edition (5.1 and 7).

param(
  [string]$Root = '',
  [string]$Out = $null
)
$ErrorActionPreference = 'Stop'
if (-not $Root) {
  $Root = Split-Path -Parent $MyInvocation.MyCommand.Path
}

$pkg = Get-Content (Join-Path $Root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$id = $pkg.name
$publisher = if ($pkg.publisher) { $pkg.publisher } else { 'local' }
$version = $pkg.version
$displayName = $pkg.displayName
$description = $pkg.description
if (-not $Out) { $Out = Join-Path $Root "$id-$version.vsix" }

# Build dir lives inside the project; removed after packing.
$work = Join-Path $Root ('.vsix-build-' + [guid]::NewGuid().ToString('N'))
$extDir = Join-Path $work 'extension'
New-Item -ItemType Directory -Force -Path (Join-Path $extDir 'media') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $extDir 'src') | Out-Null

# ---- extension/ payload ---------------------------------------------------
Copy-Item (Join-Path $Root 'package.json') (Join-Path $extDir 'package.json') -Force
if (Test-Path (Join-Path $Root 'README.md')) {
  Copy-Item (Join-Path $Root 'README.md') (Join-Path $extDir 'readme.md') -Force
}
if (Test-Path (Join-Path $Root 'LICENSE')) {
  Copy-Item (Join-Path $Root 'LICENSE') (Join-Path $extDir 'LICENSE') -Force
}
Copy-Item (Join-Path $Root 'media\*') (Join-Path $extDir 'media') -Recurse -Force
Copy-Item (Join-Path $Root 'src\*')  (Join-Path $extDir 'src')  -Recurse -Force

# ---- extension.vsixmanifest ------------------------------------------------
$manifest = @"
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="zh-CN" Id="$id" Version="$version" Publisher="$publisher" />
    <DisplayName>$displayName</DisplayName>
    <Description xml:space="preserve">$description</Description>
    <Tags>deepseek;harness;agent;chat;vscode</Tags>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" Version="[1.85.0,)" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Code.Readme" Path="extension/readme.md" Addressable="true" />
  </Assets>
</PackageManifest>
"@
[System.IO.File]::WriteAllText(
  (Join-Path $work 'extension.vsixmanifest'),
  $manifest,
  (New-Object System.Text.UTF8Encoding($false))
)

# ---- [Content_Types].xml ----------------------------------------------------
$contentTypes = @"
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="vsixmanifest" ContentType="application/vsixmanifest"/>
  <Default Extension="js" ContentType="text/javascript"/>
  <Default Extension="json" ContentType="application/json"/>
  <Default Extension="md" ContentType="text/markdown"/>
  <Default Extension="svg" ContentType="image/svg+xml"/>
  <Default Extension="xml" ContentType="text/xml"/>
  <Default Extension="html" ContentType="text/html"/>
  <Default Extension="css" ContentType="text/css"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="jpg" ContentType="image/jpeg"/>
  <Default Extension="gif" ContentType="image/gif"/>
  <Default Extension="webp" ContentType="image/webp"/>
  <Default Extension="woff" ContentType="font/woff"/>
  <Default Extension="woff2" ContentType="font/woff2"/>
  <Default Extension="ttf" ContentType="font/ttf"/>
</Types>
"@
[System.IO.File]::WriteAllText(
  (Join-Path $work '[Content_Types].xml'),
  $contentTypes,
  (New-Object System.Text.UTF8Encoding($false))
)

# ---- zip it up as .vsix ------------------------------------------------------
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
if (Test-Path $Out) { Remove-Item $Out -Force }
$zip = [System.IO.Compression.ZipFile]::Open($Out, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  Get-ChildItem $work -Recurse -File | ForEach-Object {
    $rel = $_.FullName.Substring($work.Length + 1).Replace('\', '/')
    $entry = $zip.CreateEntry($rel, [System.IO.Compression.CompressionLevel]::Optimal)
    $es = $entry.Open()
    try {
      $bytes = [System.IO.File]::ReadAllBytes($_.FullName)
      $es.Write($bytes, 0, $bytes.Length)
    } finally { $es.Dispose() }
  }
} finally { $zip.Dispose() }

Remove-Item $work -Recurse -Force
Write-Host "Packed: $Out ($((Get-Item $Out).Length) bytes)"
