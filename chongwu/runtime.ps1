$projectRoot = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $PSScriptRoot 'server.mjs'

function Get-ChongwuDataDirectory {
    if ($env:CHONGWU_DATA_DIR) {
        $directory = $env:CHONGWU_DATA_DIR
        if (![IO.Path]::IsPathRooted($directory)) { $directory = Join-Path $projectRoot $directory }
        $fullPath = [IO.Path]::GetFullPath($directory)
        if ($fullPath.Length -gt ([IO.Path]::GetPathRoot($fullPath)).Length) { return $fullPath.TrimEnd('\', '/') }
        return $fullPath
    }
    if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'installed.marker') -PathType Leaf) {
        $localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [Environment]::GetFolderPath('LocalApplicationData') }
        return [IO.Path]::GetFullPath((Join-Path $localAppData 'ChongwuCanvas\data'))
    }
    return Join-Path $projectRoot '.chongwu-data'
}

function Get-ChongwuHash([string]$Value) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Value))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Enter-ChongwuGatewayLock([string]$StateDirectory) {
    $name = 'Local\ChongwuCanvas-' + (Get-ChongwuHash ($StateDirectory.ToLowerInvariant()))
    $lock = New-Object Threading.Mutex($false, $name)
    try {
        try { [void]$lock.WaitOne() }
        catch [Threading.AbandonedMutexException] { }
        return $lock
    } catch {
        $lock.Dispose()
        throw
    }
}

function Get-ChongwuManagedProcess([string]$Record) {
    if (!(Test-Path -LiteralPath $Record -PathType Leaf)) { return }
    $processId = 0
    if (![int]::TryParse([IO.File]::ReadAllText($Record).Trim(), [ref]$processId) -or $processId -le 0) { return }
    $info = Get-CimInstance Win32_Process -Filter "ProcessId = $processId"
    if (!$info) { return }
    $entryPattern = '(?i)(?:^|\s)(?:"' + [regex]::Escape($entry) + '"|' + [regex]::Escape($entry) + ')(?=\s|$)'
    if ($info.Name -ne 'node.exe' -or !$info.CommandLine -or $info.CommandLine -notmatch $entryPattern) { return }
    return $info
}
