# Windows beep worker for the broadcast companion.
# Reads one base64-encoded WAV path per line on stdin and plays it
# synchronously with SoundPlayer, then writes one JSON line on stdout.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8

function Send-Event($payload) {
  [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress -Depth 4))
  [Console]::Out.Flush()
}

try {
  Add-Type -AssemblyName System
  $player = New-Object System.Media.SoundPlayer
  Send-Event @{ event = 'ready' }
} catch {
  Send-Event @{ event = 'fatal'; error = $_.Exception.Message }
  exit 1
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line -eq 'quit') { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $path = ''
  try {
    $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))
    $player.SoundLocation = $path
    $player.Load()
    $player.PlaySync()
    Send-Event @{ ok = $true }
  } catch {
    $pathStatus = 'not provided'
    if ($path) {
      try { $pathStatus = [string](Test-Path -LiteralPath $path -PathType Leaf) }
      catch { $pathStatus = 'invalid' }
    }
    Send-Event @{ ok = $false; error = ("Beep path: {0}; exists: {1}; error: {2}" -f $path, $pathStatus, $_.Exception.Message) }
  }
}
try { $player.Dispose() } catch { }
