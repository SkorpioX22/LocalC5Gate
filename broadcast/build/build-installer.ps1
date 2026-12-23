param(
    [Parameter(Mandatory = $true)]
    [string]$NodeDirectory,
    [string]$InnoCompiler = "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe"
)

$ErrorActionPreference = "Stop"
$nodeDir = (Resolve-Path -LiteralPath $NodeDirectory).Path
$nodeLicense = Join-Path $nodeDir "LICENSE"
if (-not (Test-Path -LiteralPath (Join-Path $nodeDir "node.exe") -PathType Leaf) -or
    -not (Test-Path -LiteralPath $nodeLicense -PathType Leaf)) {
    throw "Use an extracted official Windows x64 Node.js ZIP with node.exe and LICENSE."
}
if (-not (Test-Path -LiteralPath $InnoCompiler -PathType Leaf)) {
    throw "Inno Setup compiler not found. Pass its ISCC.exe path with -InnoCompiler."
}

$broadcastDir = Split-Path -Parent $PSScriptRoot
$package = Get-Content (Join-Path $broadcastDir "package.json") -Raw | ConvertFrom-Json
$originalPath = $env:PATH
try {
    $env:PATH = "$nodeDir;$originalPath"
    & (Join-Path $PSScriptRoot "build.ps1")
} finally {
    $env:PATH = $originalPath
}

& $InnoCompiler "/DAppVersion=$($package.version)" "/DNodeLicense=$nodeLicense" (Join-Path $PSScriptRoot "installer.iss")
if ($LASTEXITCODE -ne 0) { throw "ISCC.exe failed with exit code $LASTEXITCODE." }
