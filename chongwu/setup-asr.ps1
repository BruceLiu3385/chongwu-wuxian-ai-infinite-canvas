param([switch]$InstallModel)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'runtime.ps1')
$state = Get-ChongwuDataDirectory
$venv = Join-Path $state 'asr-venv'
$interpreter = Join-Path $venv 'Scripts\python.exe'
if (!(Test-Path -LiteralPath $interpreter)) {
    $python = (Get-Command python.exe -ErrorAction Stop).Source
    New-Item -ItemType Directory -Force -Path $state | Out-Null
    & $python -m venv $venv
    if ($LASTEXITCODE) { throw 'Failed to create the local Python environment.' }
}
& $interpreter -m pip install --index-url https://pypi.org/simple 'faster-whisper==1.2.1'
if ($LASTEXITCODE) { throw 'Could not install the local transcription dependencies.' }
& $interpreter -I -X utf8 (Join-Path $PSScriptRoot 'asr.py') --check
if ($LASTEXITCODE) { throw 'The Whisper environment did not pass its readiness check.' }

if ($InstallModel) {
    $modelDirectory = Join-Path $state 'models\faster-whisper-small'
    $fetchModel = @'
import sys
from huggingface_hub import snapshot_download

snapshot_download(
    'Systran/faster-whisper-small',
    revision='536b0662742c02347bc0e980a01041f333bce120',
    local_dir=sys.argv[1],
    allow_patterns=['config.json', 'model.bin', 'tokenizer.json', 'vocabulary.txt'],
)
'@
    & $interpreter -I -X utf8 -c $fetchModel $modelDirectory
    if ($LASTEXITCODE) { throw 'Could not download the pinned Whisper model.' }
}
