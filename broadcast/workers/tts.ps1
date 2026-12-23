# Windows SAPI speech worker for the broadcast companion.
# Reads tab-separated requests on stdin: id, voice(base64), text(base64), rate, volume.
# Writes one JSON line per event on stdout: ready, fatal, or {id, ok, error}.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8

function Send-Event($payload) {
  [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress -Depth 6))
  [Console]::Out.Flush()
}

function Decode-Base64([string]$value) {
  if ([string]::IsNullOrEmpty($value)) { return '' }
  return [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($value))
}

try {
  Add-Type -AssemblyName System.Speech
  $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
  $voices = New-Object System.Collections.ArrayList
  foreach ($v in $synth.GetInstalledVoices()) {
    if ($v.Enabled) {
      $info = $v.VoiceInfo
      [void]$voices.Add([pscustomobject]@{
        name = $info.Name
        culture = $info.Culture.Name
        gender = [string]$info.Gender
      })
    }
  }
  Send-Event @{ event = 'ready'; voices = @($voices); default = $synth.Voice.Name }
} catch {
  Send-Event @{ event = 'fatal'; error = $_.Exception.Message }
  exit 1
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line -eq 'quit') { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }

  $id = ''
  try {
    $parts = $line.Split("`t")
    if ($parts.Length -lt 5) { throw 'Malformed speech request' }
    $id = $parts[0]
    $voice = Decode-Base64 $parts[1]
    $text = Decode-Base64 $parts[2]
    $rate = [int]$parts[3]
    $volume = [int]$parts[4]

    if ($voice) {
      try { $synth.SelectVoice($voice) } catch { }
    }
    $synth.Rate = [Math]::Max(-10, [Math]::Min(10, $rate))
    $synth.Volume = [Math]::Max(0, [Math]::Min(100, $volume))
    $synth.Speak($text)
    Send-Event @{ id = $id; ok = $true }
  } catch {
    Send-Event @{ id = $id; ok = $false; error = $_.Exception.Message }
  }
}
try { $synth.Dispose() } catch { }
