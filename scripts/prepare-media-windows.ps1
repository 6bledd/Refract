$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if ((& node -p 'process.platform + process.arch') -ne 'win32x64' -or
    ($env:TAURI_ENV_ARCH -and $env:TAURI_ENV_ARCH -ne 'x86_64')) {
    throw 'The bundled media runtime currently targets Windows x64. Build with x64 Node and target x86_64-pc-windows-msvc.'
}

$root = Split-Path -Parent $PSScriptRoot
$cache = Join-Path $root '.media-build'
$destination = Join-Path $root 'src-tauri/.media-runtime-build'
$manifestPath = Join-Path $PSScriptRoot 'media-windows-x64.json'
$lock = Join-Path $PSScriptRoot 'media-windows-x64.lock.txt'
$notice = Join-Path $PSScriptRoot 'media-windows-THIRD-PARTY.md'
$verifier = Join-Path $PSScriptRoot 'verify-media-windows.py'
$fingerprint = (Get-FileHash -LiteralPath $PSCommandPath, $manifestPath, $lock, $notice, $verifier).Hash -join ','
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
New-Item -ItemType Directory -Force -Path $cache | Out-Null

function Invoke-WithFileLockRetry([string]$operation, [scriptblock]$action, [switch]$DirectoryRename) {
    for ($attempt = 0; ; $attempt++) {
        try {
            return & $action
        } catch {
            $cause = $_.Exception.GetBaseException()
            $code = $cause.HResult -band 65535
            # Windows can also report access denied for a directory with an open child.
            if ($code -notin 32, 33 -and !($DirectoryRename -and $code -eq 5)) {
                throw
            }
            if ($attempt -ge 7) {
                throw "$operation failed after retrying Windows error ${code}. $($cause.Message)"
            }
            Write-Warning "$operation will retry Windows error $code."
            Start-Sleep -Milliseconds ([Math]::Min(2000, 125 * [Math]::Pow(2, $attempt)))
        }
    }
}

$buildLock = Invoke-WithFileLockRetry "Acquire media build lock in $cache" {
    [IO.File]::Open((Join-Path $cache 'prepare.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
}
try {
    $stampPath = Join-Path $destination '.build-inputs'
    if ((Test-Path -LiteralPath $stampPath -PathType Leaf) -and
        (Get-Content -LiteralPath $stampPath -Raw).TrimEnd() -eq $fingerprint) {
        Write-Host "Reusing verified Windows media runtime at $destination"
        return
    }

    foreach ($entry in $manifest.PSObject.Properties) {
        $download = Join-Path $cache $entry.Name
        if (!(Test-Path -LiteralPath $download) -or (Get-FileHash -LiteralPath $download).Hash -ne $entry.Value.sha256) {
            Write-Host "Downloading verified build input $($entry.Name)"
            Invoke-WebRequest -UseBasicParsing -Uri $entry.Value.url -OutFile $download
        }
        if ((Get-FileHash -LiteralPath $download).Hash -ne $entry.Value.sha256) {
            throw "SHA-256 mismatch for $($entry.Name)."
        }
    }

    $work = Join-Path $cache ([guid]::NewGuid().ToString())
    $staged = Join-Path $work 'media-runtime'
    $pythonDir = Join-Path $staged 'python'
    $bin = Join-Path $staged 'bin'
    $notices = Join-Path $staged 'licenses'
    $python = Join-Path $pythonDir 'python.exe'
    $previous = Join-Path $work 'previous'
    $oldPath = $env:PATH
    $oldTemp = $env:TEMP
    $oldTmp = $env:TMP
    $scratch = Join-Path $work 'tmp'
    New-Item -ItemType Directory -Path $bin, $notices, $scratch | Out-Null

    function Invoke-Checked($program, [string[]]$arguments) {
        & $program @arguments
        if ($LASTEXITCODE -ne 0) { throw "$program exited with code $LASTEXITCODE." }
    }

    try {
        $env:TEMP = $scratch
        $env:TMP = $scratch
        Expand-Archive -LiteralPath (Join-Path $cache 'python.zip') -DestinationPath $pythonDir
        # The relative entries in this file are the only Python import roots.
        Set-Content -LiteralPath (Join-Path $pythonDir 'python313._pth') -Encoding ascii -Value @(
            'python313.zip', '.', 'packages'
        )
        $pipRunner = "import runpy,sys;sys.path.insert(0,sys.argv.pop(1));runpy.run_module('pip',run_name='__main__')"
        $pipArgs = @('-I', '-c', $pipRunner, (Join-Path $cache 'pip.whl'), '--isolated',
            '--disable-pip-version-check', '--cache-dir', (Join-Path $cache 'pip-cache'))
        $installedWheels = Join-Path $work 'installed-wheels'
        Invoke-Checked $python ($pipArgs + @(
            'install', '--no-index', '--no-deps', '--ignore-installed', '--require-hashes',
            '--only-binary=:all:', '--no-compile', '--target', $installedWheels, '-r', $lock
        ))
        # pip moves directories from its private temporary tree. Copy them into the
        # bundle so they inherit the staging directory's Windows permissions.
        Copy-Item -LiteralPath $installedWheels -Destination (Join-Path $pythonDir 'packages') -Recurse
        Invoke-Checked $python ($pipArgs + @('check'))

        $ffmpegUnpacked = Join-Path $work 'ffmpeg'
        Expand-Archive -LiteralPath (Join-Path $cache 'ffmpeg.zip') -DestinationPath $ffmpegUnpacked
        $ffmpeg = Join-Path $ffmpegUnpacked 'ffmpeg-n8.1.3-39-g660b5aa7db-win64-lgpl-shared-8.1'
        foreach ($tool in 'ffmpeg.exe', 'ffprobe.exe') {
            Copy-Item -LiteralPath (Join-Path $ffmpeg "bin/$tool") -Destination $bin
        }
        Get-ChildItem -LiteralPath (Join-Path $ffmpeg 'bin') -Filter '*.dll' |
            Copy-Item -Destination $bin
        Copy-Item -LiteralPath (Join-Path $ffmpeg 'LICENSE.txt') -Destination (Join-Path $notices 'FFmpeg-LICENSE.txt')
        Expand-Archive -LiteralPath (Join-Path $cache 'deno.zip') -DestinationPath $bin
        Copy-Item -LiteralPath (Join-Path $cache 'deno-LICENSE.md') -Destination $notices
        Copy-Item -LiteralPath $notice -Destination (Join-Path $staged 'THIRD-PARTY.md')
        Copy-Item -LiteralPath $manifestPath, $lock -Destination $staged

        $env:PATH = $bin
        Invoke-Checked $python @('-I', '-B', '-X', 'utf8', $verifier, $staged)
        Set-Content -LiteralPath (Join-Path $staged '.build-inputs') -Encoding ascii -Value $fingerprint

        # Same-volume renames publish a complete tree without merging files.
        if (Test-Path -LiteralPath $destination) {
            Invoke-WithFileLockRetry "Retire build runtime $destination" {
                [IO.Directory]::Move($destination, $previous)
            } -DirectoryRename
        }
        try {
            Invoke-WithFileLockRetry "Publish build runtime from $staged to $destination" {
                [IO.Directory]::Move($staged, $destination)
            } -DirectoryRename
        } catch {
            if (Test-Path -LiteralPath $previous) {
                Invoke-WithFileLockRetry "Restore build runtime from $previous to $destination" {
                    [IO.Directory]::Move($previous, $destination)
                } -DirectoryRename
            }
            throw
        }
        Write-Host "Verified Windows media runtime staged at $destination"
    } finally {
        $env:PATH = $oldPath
        $env:TEMP = $oldTemp
        $env:TMP = $oldTmp
        $resolvedWork = (Resolve-Path -LiteralPath $work).Path
        if ((Split-Path -Parent $resolvedWork) -eq (Resolve-Path -LiteralPath $cache).Path -and
            (!(Test-Path -LiteralPath $previous) -or (Test-Path -LiteralPath $destination))) {
            try {
                Invoke-WithFileLockRetry "Clean media build scratch directory $resolvedWork" {
                    [IO.Directory]::Delete($resolvedWork, $true)
                }
            } catch {
                Write-Warning "Could not clean media build scratch directory ${resolvedWork}: $_"
            }
        }
    }
} finally {
    $buildLock.Dispose()
}
