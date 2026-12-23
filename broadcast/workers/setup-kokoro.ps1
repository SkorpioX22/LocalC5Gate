param(
  [string]$DataDir = "$env:LOCALAPPDATA\FPVGateBroadcast\data",
  [string]$Python = "py"
)

$ErrorActionPreference = "Stop"
$InstallDir = Join-Path $DataDir "kokoro"
$VenvPython = Join-Path $InstallDir "venv\Scripts\python.exe"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

if (-not (Test-Path $VenvPython)) {
  & $Python -3.12 -m venv (Join-Path $InstallDir "venv")
  if ($LASTEXITCODE -ne 0) {
    throw "Could not create Python 3.12 environment. Install Python 3.12 and enable the py launcher."
  }
}

& $VenvPython -m pip install --disable-pip-version-check "kokoro-onnx==0.6.1"
if ($LASTEXITCODE -ne 0) { throw "Could not install kokoro-onnx." }

$release = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1"
$files = @(
  @{ Name = "kokoro-v1.0.onnx"; Url = "$release/kokoro-v1.0.onnx"; MinimumBytes = 300000000 },
  @{ Name = "voices-v1.0.bin"; Url = "$release/voices-v1.0.bin"; MinimumBytes = 25000000 }
)
foreach ($file in $files) {
  $target = Join-Path $InstallDir $file.Name
  if (-not (Test-Path $target) -or (Get-Item $target).Length -lt $file.MinimumBytes) {
    Invoke-WebRequest -Uri $file.Url -OutFile "$target.partial"
    if ((Get-Item "$target.partial").Length -lt $file.MinimumBytes) {
      Remove-Item "$target.partial" -ErrorAction SilentlyContinue
      throw "Downloaded $($file.Name) is smaller than expected."
    }
    Move-Item -Force "$target.partial" $target
  }
}

Write-Host "Kokoro local voice is installed in $InstallDir"
Write-Host "Restart FPVGate Broadcast, then choose Kokoro local natural voice in Announcements."
