$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'runtime.ps1')
$state = Get-ChongwuDataDirectory
$lock = Enter-ChongwuGatewayLock $state
try {
    $record = Join-Path $state 'gateway.pid'
    $info = Get-ChongwuManagedProcess $record
    if (!$info) { Write-Output 'No running Chongwu Canvas started by this launcher.'; return }
    $process = Get-Process -Id $info.ProcessId -ErrorAction SilentlyContinue
    if ($process) {
        Stop-Process -InputObject $process
        $process.WaitForExit()
    }
    Remove-Item -LiteralPath $record -Force
    Write-Output 'Chongwu Canvas stopped.'
} finally {
    $lock.ReleaseMutex()
    $lock.Dispose()
}
