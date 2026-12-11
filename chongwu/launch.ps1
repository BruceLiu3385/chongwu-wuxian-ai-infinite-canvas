param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'runtime.ps1')
$state = Get-ChongwuDataDirectory
$canvasPort = if ($env:CHONGWU_PORT) { [int]$env:CHONGWU_PORT } else { 4317 }
if ($canvasPort -lt 1 -or $canvasPort -gt 65535) { throw 'CHONGWU_PORT must be between 1 and 65535.' }
$url = "http://127.0.0.1:$canvasPort"
$instance = Get-ChongwuHash ($projectRoot.ToLowerInvariant() + "`n" + $state.ToLowerInvariant())

function Get-ChongwuHealth {
    try {
        $req = [Net.HttpWebRequest]::Create("$url/cw/health")
        $req.Proxy = $null
        $req.Timeout = 1200
        $response = $req.GetResponse()
        try {
            $reader = New-Object IO.StreamReader($response.GetResponseStream())
            $health = $reader.ReadToEnd() | ConvertFrom-Json
            if ($health.product -eq 'chongwu-canvas') { return $health }
        } finally { $response.Close() }
    } catch { return }
}

$lock = Enter-ChongwuGatewayLock $state
try {
    $record = Join-Path $state 'gateway.pid'
    $running = Get-ChongwuHealth
    if ($running.instance -ne $instance) {
        if ($running.product -eq 'chongwu-canvas') {
            throw "Port $canvasPort is in use by another Chongwu Canvas. Stop that copy or set CHONGWU_PORT."
        }
        if (Get-ChongwuManagedProcess $record) {
            throw 'This data directory already has a running Chongwu Canvas. Stop it first before changing the port.'
        }
        $node = Join-Path $projectRoot 'runtime\node.exe'
        if (!(Test-Path -LiteralPath $node -PathType Leaf)) {
            $node = (Get-Command node.exe -ErrorAction Stop).Source
        }
        $build = Join-Path $projectRoot 'apps\web\dist\index.html'
        if (!(Test-Path -LiteralPath $build -PathType Leaf)) { throw 'Build the web app first: pnpm build:web' }
        New-Item -ItemType Directory -Force -Path $state | Out-Null
        $oldDataDirectory = $env:CHONGWU_DATA_DIR
        try {
            $env:CHONGWU_DATA_DIR = $state
            $process = Start-Process -FilePath $node -ArgumentList ('"' + $entry + '"') -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $state 'gateway.log') -RedirectStandardError (Join-Path $state 'gateway-error.log')
        } finally { $env:CHONGWU_DATA_DIR = $oldDataDirectory }
        for ($i = 0; $i -lt 40; $i++) {
            if ((Get-ChongwuHealth).instance -eq $instance -or $process.HasExited) { break }
            Start-Sleep -Milliseconds 250
        }
        if ($process.HasExited -or (Get-ChongwuHealth).instance -ne $instance) {
            if (!$process.HasExited) { Stop-Process -InputObject $process -ErrorAction SilentlyContinue }
            throw "Could not start Chongwu Canvas. Check $state\gateway-error.log."
        }
        [IO.File]::WriteAllText($record, [string]$process.Id)
    }
} finally {
    $lock.ReleaseMutex()
    $lock.Dispose()
}
Write-Output $url
if (!$NoBrowser) { Start-Process $url }
