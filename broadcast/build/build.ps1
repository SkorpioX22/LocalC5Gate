# Builds dist\LocalC5Gate.exe, a single-file Windows launcher for the
# broadcast companion. It bundles the Node runtime, the companion source, the
# production node_modules and the shared lap detector, then compiles the
# C# WinForms launcher with the .NET Framework compiler that ships with
# Windows 10 and 11. Run from anywhere:
#
#   powershell -ExecutionPolicy Bypass -File broadcast\build\build.ps1
#
# Requires Node.js and npm install to have been run in broadcast\ first.
param(
    [string]$Output = "",
    [switch]$SkipSelfTest
)

$ErrorActionPreference = "Stop"
$broadcastDir = Split-Path -Parent $PSScriptRoot
$repoRoot = Split-Path -Parent $broadcastDir
if (-not $Output) { $Output = Join-Path $broadcastDir "dist\LocalC5Gate.exe" }

$fxDir = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319"
$csc = Join-Path $fxDir "csc.exe"
if (-not (Test-Path $csc)) { throw "C# compiler not found at $csc" }

$nodeCmd = Get-Command node -ErrorAction Stop
$nodeExe = $nodeCmd.Source
$nodeVersion = (& $nodeExe --version).Trim()
if ($nodeVersion -notmatch '^v(\d+)\.') { throw "Could not determine Node.js version." }
if ([int]$Matches[1] -lt 22) { throw "Node.js 22 or newer is required to bundle this app (found $nodeVersion)." }
if ((& $nodeExe -p "process.platform + '-' + process.arch").Trim() -ne "win32-x64") {
    throw "The Windows package requires an x64 Node.js runtime."
}

$modules = Join-Path $broadcastDir "node_modules"
foreach ($required in @("serialport", "ws")) {
    if (-not (Test-Path (Join-Path $modules $required))) {
        throw "Missing broadcast\node_modules\$required. Run npm install in broadcast\ first."
    }
}
$prebuild = Join-Path $modules "@serialport\bindings-cpp\prebuilds\win32-x64\@serialport+bindings-cpp.node"
if (-not (Test-Path $prebuild)) { throw "Missing Windows serialport prebuild: $prebuild" }

$stageRoot = Join-Path $env:TEMP "fpvgate-broadcast-build"
if (Test-Path $stageRoot) { Remove-Item -Recurse -Force $stageRoot }
$stage = Join-Path $stageRoot "payload"
$stageBroadcast = Join-Path $stage "broadcast"
New-Item -ItemType Directory -Force -Path $stageBroadcast, (Join-Path $stage "multipilot\web") | Out-Null

Write-Host "Staging companion files..."
Copy-Item (Join-Path $broadcastDir "src") (Join-Path $stageBroadcast "src") -Recurse -Force
Copy-Item (Join-Path $broadcastDir "public") (Join-Path $stageBroadcast "public") -Recurse -Force
Copy-Item (Join-Path $broadcastDir "workers") (Join-Path $stageBroadcast "workers") -Recurse -Force
Copy-Item (Join-Path $broadcastDir "package.json") $stageBroadcast -Force
Copy-Item (Join-Path $broadcastDir "package-lock.json") $stageBroadcast -Force
Copy-Item (Join-Path $repoRoot "multipilot\web\laps.js") (Join-Path $stage "multipilot\web\laps.js") -Force
Copy-Item (Join-Path $repoRoot "multipilot\web\c5mk-link.js") (Join-Path $stage "multipilot\web\c5mk-link.js") -Force
Copy-Item $nodeExe (Join-Path $stage "node.exe") -Force

$stageModules = Join-Path $stageBroadcast "node_modules"
Copy-Item $modules $stageModules -Recurse -Force
Remove-Item (Join-Path $stageModules "playwright-core") -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $stageModules ".bin") -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $stageModules ".package-lock.json") -Force -ErrorAction SilentlyContinue
$prebuildsRoot = Join-Path $stageModules "@serialport\bindings-cpp\prebuilds"
if (Test-Path $prebuildsRoot) {
    Get-ChildItem $prebuildsRoot -Directory | Where-Object { $_.Name -ne "win32-x64" } | Remove-Item -Recurse -Force
}

$zipPath = Join-Path $stageRoot "payload.zip"
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($stage, $zipPath, [System.IO.Compression.CompressionLevel]::Optimal, $false)
$payloadBytes = (Get-Item $zipPath).Length
Write-Host ("Payload: {0:N1} MB compressed" -f ($payloadBytes / 1MB))

$sha = [System.Security.Cryptography.SHA256]::Create()
$stream = [System.IO.File]::OpenRead($zipPath)
try { $hash = $sha.ComputeHash($stream) } finally { $stream.Close(); $sha.Dispose() }
$payloadId = (-join ($hash | ForEach-Object { $_.ToString("x2") })).Substring(0, 40)

$pkg = Get-Content (Join-Path $broadcastDir "package.json") -Raw | ConvertFrom-Json
$infoCode = @"
namespace FpvGateBroadcast {
    internal static class LauncherInfo {
        public const string Version = "$($pkg.version)";
        public const string PayloadId = "$payloadId";
    }
}
"@
$infoPath = Join-Path $stageRoot "LauncherInfo.g.cs"
[System.IO.File]::WriteAllText($infoPath, $infoCode, (New-Object System.Text.UTF8Encoding($false)))

$outDir = Split-Path -Parent $Output
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$iconPath = Join-Path $broadcastDir "launcher\assets\app.ico"
$logoPath = Join-Path $broadcastDir "launcher\assets\logo.png"
$manifestPath = Join-Path $broadcastDir "launcher\app.manifest"

$cscArgs = @(
    "/nologo",
    "/target:winexe",
    "/optimize+",
    "/platform:anycpu",
    "/out:$Output",
    "/win32icon:$iconPath",
    "/win32manifest:$manifestPath",
    "/r:$fxDir\System.dll",
    "/r:$fxDir\System.Core.dll",
    "/r:$fxDir\System.Drawing.dll",
    "/r:$fxDir\System.Windows.Forms.dll",
    "/r:$fxDir\System.Web.Extensions.dll",
    "/r:$fxDir\System.Configuration.dll",
    "/r:$fxDir\System.IO.Compression.dll",
    "/resource:$zipPath,payload.zip",
    "/resource:$logoPath,logo.png",
    "/resource:$iconPath,app.ico",
    (Join-Path $broadcastDir "launcher\Launcher.cs"),
    (Join-Path $broadcastDir "launcher\MainForm.cs"),
    $infoPath
)
Write-Host "Compiling launcher..."
& $csc @cscArgs
if ($LASTEXITCODE -ne 0) { throw "csc.exe failed with exit code $LASTEXITCODE" }

$exe = Get-Item $Output
Write-Host ("Built {0} ({1:N1} MB)" -f $exe.FullName, ($exe.Length / 1MB))

if (-not $SkipSelfTest) {
    Write-Host "Running packaged self-test (simulated receiver)..."
    $resultFile = Join-Path $stageRoot "selftest.txt"
    $proc = Start-Process -FilePath $exe.FullName -ArgumentList @("--self-test", "--result-file", $resultFile) -Wait -PassThru
    if (Test-Path $resultFile) {
        Get-Content $resultFile | ForEach-Object { Write-Host "  $_" }
    }
    if ($proc.ExitCode -ne 0) { throw "Packaged self-test failed with exit code $($proc.ExitCode)" }
}

Remove-Item -Recurse -Force $stageRoot -ErrorAction SilentlyContinue
Write-Host "Done."
