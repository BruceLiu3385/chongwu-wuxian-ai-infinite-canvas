param([switch]$List)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
    if ($List) {
        $voices = @($synth.GetInstalledVoices() | Where-Object Enabled | ForEach-Object { $_.VoiceInfo.Name })
        $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $voices -Compress))
    } else {
        $payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
        if ($payload.voice) { $synth.SelectVoice([string]$payload.voice) }
        $stream = New-Object IO.MemoryStream
        try {
            $synth.SetOutputToWaveStream($stream)
            $synth.Speak([string]$payload.text)
            $synth.SetOutputToNull()
            $bytes = $stream.ToArray()
        } finally { $stream.Dispose() }
    }
    [Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)
} finally { $synth.Dispose() }
