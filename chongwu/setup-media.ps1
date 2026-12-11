$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'runtime.ps1')
$tools = Join-Path (Get-ChongwuDataDirectory) 'tools'
$names = @('ffmpeg.exe', 'ffprobe.exe')
$missing = @($names | Where-Object { !(Test-Path -LiteralPath (Join-Path $tools $_) -PathType Leaf) })
if (!$missing.Count) {
    Write-Output 'Project FFmpeg and FFprobe are already installed.'
    return
}

$source = 'https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.1-essentials_build.zip'
$expectedHash = 'B9BBBB3ACECE000CBEEC994F856649354E52C773807841E78908374B24D658FD'
$archivePath = Join-Path ([IO.Path]::GetTempPath()) ("chongwu-ffmpeg-" + [guid]::NewGuid() + '.zip')
$staged = [ordered]@{}
Add-Type -AssemblyName System.IO.Compression.FileSystem
try {
    Invoke-WebRequest -Uri $source -UseBasicParsing -OutFile $archivePath
    $actualHash = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash
    if ($actualHash -ne $expectedHash) { throw 'The FFmpeg archive checksum did not match its published SHA-256.' }

    New-Item -ItemType Directory -Path $tools -Force | Out-Null
    $archive = [IO.Compression.ZipFile]::OpenRead($archivePath)
    try {
        foreach ($name in $names + 'LICENSE') {
            $entryName = if ($name -eq 'LICENSE') { 'ffmpeg-9.1-essentials_build/LICENSE' } else { 'ffmpeg-9.1-essentials_build/bin/' + $name }
            $entry = $archive.GetEntry($entryName)
            if (!$entry -and $name -eq 'LICENSE') { continue }
            if (!$entry) { throw "The verified archive did not contain $entryName." }
            $destination = Join-Path $tools $name
            $temporary = Join-Path $tools ('.' + [guid]::NewGuid() + '.tmp')
            $staged[$destination] = $temporary
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $temporary)
        }
    } finally {
        $archive.Dispose()
    }
    foreach ($destination in $staged.Keys) {
        Move-Item -LiteralPath $staged[$destination] -Destination $destination -Force
    }
    Write-Output "Installed verified FFmpeg and FFprobe under $tools."
} finally {
    foreach ($temporary in $staged.Values) {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
    }
    if (Test-Path -LiteralPath $archivePath) { Remove-Item -LiteralPath $archivePath -Force }
}
