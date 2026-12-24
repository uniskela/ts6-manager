param(
    [Parameter(Mandatory = $true)]
    [string]$FFmpegPath,

    [Parameter(Mandatory = $true)]
    [string]$FFmpegSha256
)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$ffmpeg = (Resolve-Path -LiteralPath $FFmpegPath).Path

if (!(Test-Path -LiteralPath $ffmpeg -PathType Leaf)) {
    throw 'FFmpeg executable missing.'
}

if ($FFmpegSha256 -notmatch '^[a-fA-F0-9]{64}$') {
    throw 'Invalid expected SHA256.'
}

$actualHash = (
    Get-FileHash -LiteralPath $ffmpeg -Algorithm SHA256
).Hash

if ($actualHash -ne $FFmpegSha256) {
    throw 'FFmpeg SHA256 verification failed.'
}

$gfxhelp = (& $ffmpeg -hide_banner -h filter=gfxcapture | Out-String)

if ($LASTEXITCODE -ne 0 -or $gfxhelp -notmatch '\bdup_frames\b') {
    throw 'FFmpeg does not support required WGC features.'
}

$dist = Join-Path $PSScriptRoot 'dist'
$portable = Join-Path $PSScriptRoot 'portable'
$payload = Join-Path $PSScriptRoot 'SingleExeLauncher\payload.zip'

foreach ($path in @($dist, $portable, $payload)) {
    if (Test-Path $path) {
        throw "Build output already exists: $path"
    }
}

Write-Host '=== PUBLISH GUI ==='

dotnet publish .\TS6Live\TS6Live.csproj `
    -c Release `
    -r win-x64 `
    --self-contained true `
    -o $dist

if ($LASTEXITCODE -ne 0) {
    throw 'GUI publish failed.'
}

Write-Host '=== PUBLISH CAPTURE WORKER ==='

dotnet publish .\TS6LiveCapture\TS6LiveCapture.csproj `
    -c Release `
    -r win-x64 `
    --self-contained true `
    -o (Join-Path $dist 'worker')

if ($LASTEXITCODE -ne 0) {
    throw 'Capture worker publish failed.'
}

Copy-Item -LiteralPath $ffmpeg `
    -Destination (Join-Path $dist 'ffmpeg.exe')

& (Join-Path $dist 'ffmpeg.exe') -version

if ($LASTEXITCODE -ne 0) {
    throw 'FFmpeg runtime validation failed.'
}

Write-Host '=== CREATE PAYLOAD ==='

Add-Type -AssemblyName System.IO.Compression.FileSystem

[System.IO.Compression.ZipFile]::CreateFromDirectory(
    $dist,
    $payload,
    [System.IO.Compression.CompressionLevel]::Optimal,
    $false
)

Write-Host '=== PUBLISH SINGLE EXE ==='

dotnet publish .\SingleExeLauncher\TS6Live.csproj `
    -c Release `
    -r win-x64 `
    --self-contained true `
    -o $portable

if ($LASTEXITCODE -ne 0) {
    throw 'Single EXE publish failed.'
}

$exe = Join-Path $portable 'TS6Live.exe'

if (!(Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw 'Portable executable missing.'
}

Write-Host '=== PORTABLE BUILD RESULT ==='

Get-Item $exe |
    Select-Object Name, Length, LastWriteTime

Get-FileHash $exe -Algorithm SHA256

Write-Host 'PORTABLE SINGLE EXE BUILD PASSED'
