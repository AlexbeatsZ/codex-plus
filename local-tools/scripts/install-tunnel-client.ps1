[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
$installRoot = Join-Path $projectRoot ".tools\tunnel-client"
$clientPath = Join-Path $installRoot "tunnel-client.exe"
$manifestPath = Join-Path $installRoot "windows-no-console.json"
$runtimeVersion = "0.0.13-no-console.2"

if ((Test-Path -LiteralPath $clientPath -PathType Leaf) -and (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    $installed = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    if ($installed.windowsNoConsole -eq $true -and $installed.version -eq $runtimeVersion) {
        & $clientPath -v
        exit $LASTEXITCODE
    }
}

$architecture = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "amd64" }
$headers = @{ "User-Agent" = "codex-chat-local-tools" }
$assetName = "tunnel-client-v$runtimeVersion-windows-$architecture.zip"
$assetUrl = "https://github.com/AlexbeatsZ/codex-plus/releases/download/tunnel-client-v$runtimeVersion/$assetName"

$agentsRoot = [IO.Path]::GetFullPath((Join-Path ([IO.Path]::GetTempPath()) ".agents"))
$temporaryRoot = [IO.Path]::GetFullPath((Join-Path $agentsRoot "codex-chat-local-tools-tunnel-install"))
if (-not $temporaryRoot.StartsWith($agentsRoot, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to use a temporary directory outside $agentsRoot."
}

New-Item -ItemType Directory -Force -Path $temporaryRoot | Out-Null
$archivePath = Join-Path $temporaryRoot $assetName
$expandedPath = Join-Path $temporaryRoot "expanded"

try {
    Invoke-WebRequest -Headers $headers -Uri $assetUrl -OutFile $archivePath
    Expand-Archive -LiteralPath $archivePath -DestinationPath $expandedPath
    $downloadedManifest = Get-Content -LiteralPath (Join-Path $expandedPath "windows-no-console.json") -Raw | ConvertFrom-Json
    if ($downloadedManifest.windowsNoConsole -ne $true -or $downloadedManifest.version -ne $runtimeVersion -or $downloadedManifest.architecture -ne $architecture) {
        throw "The downloaded Tunnel runtime does not match the required console-free Windows build."
    }
    New-Item -ItemType Directory -Force -Path $installRoot | Out-Null
    Copy-Item -Path (Join-Path $expandedPath "*") -Destination $installRoot -Recurse -Force
} finally {
    if (Test-Path -LiteralPath $temporaryRoot) {
        Remove-Item -LiteralPath $temporaryRoot -Recurse -Force
    }
}

if (-not (Test-Path -LiteralPath $clientPath -PathType Leaf)) {
    throw "The archive did not contain tunnel-client.exe."
}

& $clientPath -v
exit $LASTEXITCODE
