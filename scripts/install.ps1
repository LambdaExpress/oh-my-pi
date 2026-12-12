# OMP Coding Agent Installer for Windows
# Usage: irm https://raw.githubusercontent.com/LambdaExpress/oh-my-pi/release/scripts/install.ps1 | iex
#
# Or with options:
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/LambdaExpress/oh-my-pi/release/scripts/install.ps1))) -Source
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/LambdaExpress/oh-my-pi/release/scripts/install.ps1))) -Binary
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/LambdaExpress/oh-my-pi/release/scripts/install.ps1))) -Source -Ref dev
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/LambdaExpress/oh-my-pi/release/scripts/install.ps1))) -Binary -Ref code-1
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/LambdaExpress/oh-my-pi/release/scripts/install.ps1))) -Uninstall
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/LambdaExpress/oh-my-pi/release/scripts/install.ps1))) -Purge
#
# -Source builds the fork checkout with Bun and the native toolchain (default dev).
# -Ref takes any tag/commit/branch with -Source. Default/code-N binaries come
# from the fork's GitHub Releases. Explicit v<version> refs or $env:PI_BUILD_URL
# select the build service (default https://build.stencil.so). Both verify
# sha256 before replacing an install; downloaded assets must also match
# the host asset name and exact file size.
#
# -Uninstall removes omp: the binary this script installs (and the user PATH
# entry it added), or the bun/npm global package. It keeps omp's state
# directory (%USERPROFILE%\.omp, or $env:PI_CONFIG_DIR under the profile)
# unless -Purge explicitly requests deletion. -Help never changes anything.

[CmdletBinding()]
param(
    [switch]$Source,
    [switch]$Binary,
    [string]$Ref,
    [switch]$Uninstall,
    [switch]$Purge,
    [Alias("h")][switch]$Help
)

if ($Help) {
    Write-Host @"
Usage: install.ps1 [-Source | -Binary] [-Ref <ref>]
       install.ps1 -Uninstall
       install.ps1 -Purge

  -Source       Build LambdaExpress/oh-my-pi from source with Bun (default ref: dev)
                Requires Git and the native build toolchain; installs Bun if needed
  -Binary       Install the latest fork code-N binary (default)
  -Ref          Source tag/commit/branch, or binary code-N / v<version> release
  -Uninstall    Remove installer/bun/npm installs; retain sessions and settings
  -Purge        Uninstall and explicitly delete omp's state
  -Help, -h     Show help without installing or uninstalling

PI_INSTALL_DIR selects the binary destination. PI_BUILD_URL explicitly selects
the build service; otherwise code-N binaries come from the fork's GitHub Releases.
"@
    return
}

$ErrorActionPreference = "Stop"

if ($Source -and $Binary) {
    throw "-Source and -Binary do not combine"
}
if (($Uninstall -or $Purge) -and ($Source -or $Binary -or $PSBoundParameters.ContainsKey("Ref"))) {
    throw "-Uninstall and -Purge do not combine with -Source, -Binary or -Ref"
}
if ($PSBoundParameters.ContainsKey("Ref") -and ([string]::IsNullOrWhiteSpace($Ref) -or $Ref.StartsWith("-"))) {
    throw "Missing or invalid value for -Ref"
}

# Fail fast on hosts older than Windows PowerShell 5.1: cmdlets used below
# (e.g. Invoke-WebRequest -TimeoutSec) are missing or unreliable there and
# fail with cryptic errors halfway through the install. Anything newer,
# including PowerShell 7+, passes this check.
if ($PSVersionTable.PSVersion -lt [version]"5.1") {
    throw "Windows PowerShell 5.1 or newer is required (found $($PSVersionTable.PSVersion)). Install PowerShell 7 from https://aka.ms/powershell and re-run the installer."
}

$Repo = "LambdaExpress/oh-my-pi"
$Package = "@oh-my-pi/pi-coding-agent"
$InstallDir = if ($env:PI_INSTALL_DIR) { $env:PI_INSTALL_DIR } else { "$env:LOCALAPPDATA\omp" }
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$BuildUrl = if ($env:PI_BUILD_URL) { $env:PI_BUILD_URL.TrimEnd("/") } else { "https://build.stencil.so" }
# Windows PowerShell 5.1 (.NET Framework) does not reliably resolve
# [System.Runtime.InteropServices.RuntimeInformation] without an
# assembly-qualified name, while PowerShell 7+ (Core) loads that type from a
# different assembly — so read the OS architecture from the environment
# instead, which works on both. Prefer PROCESSOR_ARCHITEW6432 so a 32-bit
# host on 64-bit Windows still reports the OS architecture.
# Note: PROCESSOR_ARCHITEW6432 is only set for 32-bit (WOW64) processes, so
# x64 PowerShell under ARM64 emulation reports AMD64 and installs the x64
# binary (runs emulated, not natively). Native ARM64 and x86-on-ARM64 hosts
# still resolve to arm64.
$RawArchitecture = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
if (-not $RawArchitecture) {
    throw "Unable to determine Windows architecture"
}
$BuildTarget = switch ($RawArchitecture.ToUpperInvariant()) {
    "AMD64" { "windows-x86_64" }
    "ARM64" { "windows-arm64" }
    default { throw "Unsupported Windows architecture: $RawArchitecture" }
}
$MinimumBunVersion = "1.4.4"

# PowerShell 5.1 raises a terminating NativeCommandError for any line a native
# executable writes to stderr while $ErrorActionPreference is "Stop", regardless
# of the process exit code. Tools like bun and git emit normal progress on
# stderr, so run them with the preference relaxed to "Continue" and let callers
# gate on $LASTEXITCODE. Global "Stop" stays in effect for the cmdlet-driven
# operations (Invoke-WebRequest/Invoke-RestMethod) that depend on it.
function Invoke-Native {
    param([Parameter(Mandatory = $true)][scriptblock]$Command)
    $previous = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $Command
    } finally {
        $ErrorActionPreference = $previous
    }
}

function Test-BunInstalled {
    try {
        $null = Get-Command bun -ErrorAction Stop
        return $true
    } catch {
        return $false
    }
}

function Get-BunVersion {
    try {
        $versionText = (bun --version 2>$null)
        if (-not $versionText) {
            return $null
        }

        $clean = $versionText.Trim().Split("-")[0]
        return [version]$clean
    } catch {
        return $null
    }
}

function Test-BunVersion {
    param([string]$MinimumVersion)

    $currentVersion = Get-BunVersion
    if (-not $currentVersion) {
        return $false
    }

    return $currentVersion -ge [version]$MinimumVersion
}

function Assert-BunVersion {
    param([string]$MinimumVersion)

    if (-not (Test-BunVersion $MinimumVersion)) {
        $current = Get-BunVersion
        $currentText = if ($current) { $current.ToString() } else { "unknown" }
        throw "Bun $MinimumVersion or newer is required. Current version: $currentText. Upgrade Bun at https://bun.sh/docs/installation"
    }
}

function Test-GitInstalled {
    try {
        $null = Get-Command git -ErrorAction Stop
        return $true
    } catch {
        return $false
    }
}

function Find-BashShell {
    # Check Git Bash first (most common on Windows)
    $gitBash = "C:\Program Files\Git\bin\bash.exe"
    if (Test-Path $gitBash) {
        return $gitBash
    }

    # Check bash.exe on PATH (Cygwin, MSYS2, WSL)
    try {
        $bashCmd = Get-Command bash.exe -ErrorAction Stop
        return $bashCmd.Source
    } catch {
        return $null
    }
}

function Configure-BashShell {
    try {
        $settingsDir = Join-Path $env:USERPROFILE ".omp\agent"
        $settingsFile = Join-Path $settingsDir "settings.json"

        # Check if settings.json already has a shellPath configured
        if (Test-Path $settingsFile) {
            try {
                $existingSettings = Get-Content $settingsFile -Raw | ConvertFrom-Json
                if ($existingSettings.shellPath) {
                    Write-Host "Bash shell already configured: $($existingSettings.shellPath)" -ForegroundColor Cyan
                    return
                }
            } catch {
                # Invalid JSON, we'll overwrite it
            }
        }

        $bashPath = Find-BashShell

        if ($bashPath) {
            Write-Host "Found bash shell: $bashPath" -ForegroundColor Cyan

            # Create settings directory if needed
            if (-not (Test-Path $settingsDir)) {
                New-Item -ItemType Directory -Force -Path $settingsDir | Out-Null
            }

            # Read existing settings or create new. ConvertFrom-Json -AsHashtable
            # requires PowerShell 6+; build the hashtable manually so Windows
            # PowerShell 5.1 merges instead of clobbering existing settings.
            $settings = @{}
            if (Test-Path $settingsFile) {
                try {
                    $parsed = Get-Content $settingsFile -Raw | ConvertFrom-Json
                    foreach ($prop in $parsed.PSObject.Properties) {
                        $settings[$prop.Name] = $prop.Value
                    }
                } catch {
                    $settings = @{}
                }
            }

            # Set shellPath
            $settings["shellPath"] = $bashPath

            # Write settings
            $settings | ConvertTo-Json -Depth 10 | Set-Content $settingsFile -Encoding UTF8
            Write-Host "[OK] Configured shell path in $settingsFile" -ForegroundColor Green
        } else {
            Write-Host ""
            Write-Host "No bash shell found - OMP will use its built-in shell." -ForegroundColor Cyan
            Write-Host "  For shell snapshots and interactive terminals, install Git for Windows:" -ForegroundColor Cyan
            Write-Host "    https://git-scm.com/download/win" -ForegroundColor Cyan
            Write-Host "  Or set a custom path in:" -ForegroundColor Cyan
            Write-Host "    $settingsFile" -ForegroundColor Cyan
            Write-Host '    { "shellPath": "C:\\path\\to\\bash.exe" }' -ForegroundColor Cyan
        }
    } catch {
        Write-Host "[WARN] Could not configure bash shell: $_" -ForegroundColor Yellow
    }
}

function Install-Bun {
    Write-Host "Installing bun..."
    Invoke-Native { irm bun.sh/install.ps1 | iex }
    # Refresh PATH
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "User") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "Machine")
    Assert-BunVersion $MinimumBunVersion
}

function Install-FromSource {
    Write-Host "Building $Repo at ${Ref}..."
    if (-not (Test-GitInstalled)) {
        throw "git is required when installing from source"
    }

    $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("omp-install-" + [System.Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $tmpRoot | Out-Null
    try {
        $repoUrl = "https://github.com/$Repo.git"
        Invoke-Native { git clone --depth 1 --branch $Ref $repoUrl $tmpRoot 2>&1 | Out-Null }
        if ($LASTEXITCODE -ne 0) {
            Invoke-Native { git clone $repoUrl $tmpRoot }
            if ($LASTEXITCODE -ne 0) { throw "Failed to clone $repoUrl" }
            Push-Location $tmpRoot
            try {
                Invoke-Native { git checkout $Ref }
                if ($LASTEXITCODE -ne 0) { throw "Failed to checkout $Ref" }
            } finally {
                Pop-Location
            }
        }
        if (-not (Test-Path -LiteralPath (Join-Path $tmpRoot "package.json") -PathType Leaf) -or
            -not (Test-Path -LiteralPath (Join-Path $tmpRoot "packages\coding-agent\src\cli.ts") -PathType Leaf) -or
            -not (Test-Path -LiteralPath (Join-Path $tmpRoot "packages\coding-agent\scripts\build-binary.ts") -PathType Leaf)) {
            throw "Expected a buildable coding-agent workspace at $tmpRoot"
        }

        Push-Location $tmpRoot
        try {
            if (Get-Command git-lfs -CommandType Application -ErrorAction SilentlyContinue) {
                Invoke-Native { git lfs pull }
                if ($LASTEXITCODE -ne 0) { throw "Failed to pull Git LFS files" }
            }
            Invoke-Native { bun install }
            if ($LASTEXITCODE -ne 0) { throw "Failed to install source workspace dependencies" }
            Invoke-Native { bun run build:native }
            if ($LASTEXITCODE -ne 0) { throw "Failed to build the native addon; install the native toolchain and re-run" }

            $builtPath = Join-Path $tmpRoot "packages\coding-agent\dist\omp.exe"
            $buildEnvironment = @{}
            foreach ($name in @("CROSS_TARGET", "OMP_RELEASE_CODE", "OMP_BINARY_OUTFILE")) {
                $buildEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
            }
            try {
                $env:CROSS_TARGET = ""
                $env:OMP_RELEASE_CODE = "dev"
                $env:OMP_BINARY_OUTFILE = $builtPath
                Invoke-Native { bun --cwd=packages/coding-agent run build }
                if ($LASTEXITCODE -ne 0) { throw "Failed to build omp from source" }
            } finally {
                foreach ($name in $buildEnvironment.Keys) {
                    [Environment]::SetEnvironmentVariable($name, $buildEnvironment[$name], "Process")
                }
            }
            if (-not (Test-Path -LiteralPath $builtPath -PathType Leaf)) {
                throw "Source build did not produce $builtPath"
            }
            $sourceVersion = (Get-Content -LiteralPath "packages\coding-agent\package.json" -Raw | ConvertFrom-Json).version
        } finally {
            Pop-Location
        }

        $newPath = New-StagedBinaryPath
        try {
            Copy-Item -LiteralPath $builtPath -Destination $newPath
            Install-PreparedBinary -NewPath $newPath -Version $sourceVersion -ReleaseCode "dev"
        } finally {
            Remove-Item -Force -LiteralPath $newPath -ErrorAction SilentlyContinue
        }
    } finally {
        Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Get-CodeReleaseNumber {
    param([string]$Tag)
    $number = 0L
    if ($Tag -cmatch '^code-([1-9][0-9]*)$' -and
        [long]::TryParse($Matches[1], [ref]$number) -and $number -le 9007199254740991) {
        return $number
    }
    return $null
}

function Get-LatestCodeRelease {
    $Releases = @(Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases?per_page=100" -TimeoutSec 60)
    $Candidates = @(
        foreach ($Release in $Releases) {
            $code = Get-CodeReleaseNumber $Release.tag_name
            if ($Release.draft -eq $false -and $Release.prerelease -eq $false -and $null -ne $code) {
                [PSCustomObject]@{
                    Code = $code
                    Release = $Release
                }
            }
        }
    )
    $Latest = $Candidates | Sort-Object Code -Descending | Select-Object -First 1
    if (-not $Latest) {
        throw "No published code-N release is available yet"
    }
    return $Latest
}

function New-StagedBinaryPath {
    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    $outPath = Join-Path $InstallDir "omp.exe"
    if (Test-Path -LiteralPath $outPath -PathType Container) {
        throw "Refusing to replace directory $outPath"
    }
    return "$outPath.$(Get-Date -UFormat %s).$PID.new.exe"
}

function Test-AssetSize {
    param($Size)
    return ($Size -is [int] -or $Size -is [long] -or $Size -is [double] -or $Size -is [decimal]) -and
        $Size -gt 0 -and $Size -le 9007199254740991 -and [math]::Floor($Size) -eq $Size
}

# Source and release builds use the same staged identity/native checks and
# transactional placement. No user's state is touched by the runtime smoke.
function Install-PreparedBinary {
    param([string]$NewPath, [string]$Version, [string]$ReleaseCode)
    $versionOutput = (Invoke-Native { & $NewPath --version 2>&1 } | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or $versionOutput -cnotmatch '^omp/\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$') {
        throw "Prepared executable cannot start or does not identify itself as omp: $versionOutput"
    }
    $reportedVersion = $versionOutput.Substring(4) -replace '\+code\.[A-Za-z0-9]+$', ''
    if ($Version -and $reportedVersion -cne $Version) {
        throw "Prepared omp reports version ${reportedVersion}, expected ${Version}"
    }
    if ($ReleaseCode -and $versionOutput -notmatch ("\+code\." + [regex]::Escape($ReleaseCode) + '$')) {
        throw "Prepared omp reports an unexpected release code: $versionOutput"
    }

    $smokeDir = Join-Path ([System.IO.Path]::GetTempPath()) ("omp-smoke-" + [System.Guid]::NewGuid().ToString("N"))
    $smokeHome = Join-Path $smokeDir "home"
    New-Item -ItemType Directory -Force -Path $smokeHome | Out-Null
    $smokeTemp = Join-Path $smokeDir "tmp"
    New-Item -ItemType Directory -Force -Path $smokeTemp | Out-Null
    $smokeEnvironment = @{}
    foreach ($name in @("HOME", "USERPROFILE", "PI_CONFIG_DIR", "PI_CODING_AGENT_DIR", "PI_NATIVES_DIR", "OMP_PROFILE", "PI_PROFILE",
        "OMP_WORKTREE_DIR", "OMP_GITHUB_CACHE_DB", "OMP_COMMIT_CACHE_DB", "OMP_JUDGMENT_CACHE_DB", "OMP_AUTH_BROKER_SNAPSHOT_CACHE",
        "LOCALAPPDATA", "APPDATA", "TMPDIR", "TEMP", "TMP", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME")) {
        $smokeEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
    }
    try {
        $env:HOME = $smokeHome
        $env:USERPROFILE = $smokeHome
        $env:PI_CONFIG_DIR = ".omp"
        $env:PI_CODING_AGENT_DIR = Join-Path $smokeDir "agent"
        $env:PI_NATIVES_DIR = Join-Path $smokeDir "natives"
        $env:OMP_PROFILE = ""
        $env:PI_PROFILE = ""
        $env:OMP_WORKTREE_DIR = Join-Path $smokeDir "worktrees"
        $env:OMP_GITHUB_CACHE_DB = ""
        $env:OMP_COMMIT_CACHE_DB = ""
        $env:OMP_JUDGMENT_CACHE_DB = ""
        $env:OMP_AUTH_BROKER_SNAPSHOT_CACHE = ""
        $env:LOCALAPPDATA = Join-Path $smokeDir "local"
        $env:APPDATA = Join-Path $smokeDir "roaming"
        $env:TMPDIR = $smokeTemp
        $env:TEMP = $smokeTemp
        $env:TMP = $smokeTemp
        $env:XDG_CONFIG_HOME = Join-Path $smokeDir "config"
        $env:XDG_DATA_HOME = Join-Path $smokeDir "data"
        $env:XDG_STATE_HOME = Join-Path $smokeDir "state"
        $env:XDG_CACHE_HOME = Join-Path $smokeDir "cache"
        Push-Location $smokeHome
        try {
            $runtimeOutput = (Invoke-Native { & $NewPath --smoke-test 2>&1 } | Out-String).Trim()
            if ($LASTEXITCODE -ne 0) {
                throw "Prepared omp failed its embedded native/runtime smoke test: $runtimeOutput"
            }
        } finally {
            Pop-Location
        }
    } finally {
        foreach ($name in $smokeEnvironment.Keys) {
            [Environment]::SetEnvironmentVariable($name, $smokeEnvironment[$name], "Process")
        }
        Remove-Item -LiteralPath $smokeDir -Recurse -Force -ErrorAction SilentlyContinue
    }

    $outPath = Join-Path $InstallDir "omp.exe"
    $backupPath = "$outPath.$(Get-Date -UFormat %s).$PID.bak"
    $backupReady = $false
    try {
        if (Test-Path -LiteralPath $outPath) {
            Move-Item -LiteralPath $outPath -Destination $backupPath
            $backupReady = $true
        }
        Move-Item -LiteralPath $NewPath -Destination $outPath
    } catch {
        if ($backupReady) {
            Remove-Item -Force -LiteralPath $outPath -ErrorAction SilentlyContinue
            Move-Item -LiteralPath $backupPath -Destination $outPath
        }
        throw
    }
    if ($backupReady) { Remove-Item -Force -LiteralPath $backupPath -ErrorAction SilentlyContinue }

    Write-Host ""
    Write-Host "[OK] Installed $versionOutput to $outPath" -ForegroundColor Green
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $normalizedInstallDir = $InstallDir.TrimEnd("\")
    $userPathEntries = @($userPath -split ";" | Where-Object { $_ -and $_.TrimEnd("\") -ne $normalizedInstallDir })
    $newUserPath = (@($InstallDir) + $userPathEntries) -join ";"
    if ($newUserPath -ne $userPath) {
        Write-Host "Putting $InstallDir first in PATH..."
        [Environment]::SetEnvironmentVariable("Path", $newUserPath, "User")
    }
    $processPathEntries = @($env:Path -split ";" | Where-Object { $_ -and $_.TrimEnd("\") -ne $normalizedInstallDir })
    $env:Path = (@($InstallDir) + $processPathEntries) -join ";"
    Configure-BashShell
    $active = Get-Command omp -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($active -and $active.Source -ne [System.IO.Path]::GetFullPath($outPath)) {
        Write-Host "[WARN] 'omp' still resolves to $($active.Source); remove that install or move $InstallDir ahead of it on PATH." -ForegroundColor Yellow
    }
    Write-Host "Run 'omp' to get started!"
}

function Install-Binary {
    $ReleaseCode = $null
    $ReleaseTag = ""
    $ExpectedSize = $null
    $BinaryName = switch ($BuildTarget) {
        "windows-x86_64" { "omp-windows-x64.exe" }
        "windows-arm64" { "omp-windows-arm64.exe" }
    }
    $UseBuildService = [bool]$env:PI_BUILD_URL -or $Ref -like "v*"
    if ($Ref -like "code-*") {
        $UseBuildService = $false
    }
    if ($UseBuildService) {
        if ($Ref) {
            if ($Ref -notmatch '^v(\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?)$') {
                throw "Binary installs take a release tag (v<version>) for -Ref, got: $Ref`nFor branch/commit installs, use -Source with -Ref."
            }
            $RequestedVersion = $Matches[1]
            Write-Host "Fetching omp $RequestedVersion..."
            $ApiUrl = "$BuildUrl/api/products/omp/versions/$RequestedVersion/$BuildTarget"
        } else {
            Write-Host "Fetching latest release..."
            $ApiUrl = "$BuildUrl/api/products/omp/latest/${BuildTarget}?channel=stable"
        }
        try {
            $Answer = Invoke-RestMethod -Uri $ApiUrl -TimeoutSec 60
        } catch {
            throw "Failed to resolve an omp build for $BuildTarget from ${ApiUrl}: $_"
        }
        $Version = $Answer.build.version
        $ExpectedSize = $Answer.file.size
        # Match the CLI's positive safe-integer byte count, without coercing
        # JSON strings or booleans into numbers.
        $ValidSize = Test-AssetSize $ExpectedSize
        $ExpectedSha256 = "$($Answer.file.sha256)".ToLowerInvariant()
        $DownloadUrl = $Answer.download
        if ($Version -isnot [string] -or $Version -cnotmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$' -or
            $Answer.file.name -isnot [string] -or $Answer.file.name -cne $BinaryName -or -not $ValidSize -or
            $DownloadUrl -isnot [string] -or -not $DownloadUrl -or $ExpectedSha256 -notmatch '^[0-9a-f]{64}$') {
            throw "Unexpected answer from $ApiUrl"
        }
    } else {
        if ($Ref) {
            $ReleaseCode = Get-CodeReleaseNumber $Ref
            if ($null -eq $ReleaseCode) {
                throw "Binary release refs must use code-N or v<version> tags`nFor branch/commit installs, use -Source with -Ref."
            }
            Write-Host "Fetching release $Ref..."
            try {
                $Release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/tags/$Ref" -TimeoutSec 60
            } catch {
                throw "Release tag not found: $Ref`nFor branch/commit installs, use -Source with -Ref."
            }
        } else {
            Write-Host "Fetching latest code release..."
            $LatestCodeRelease = Get-LatestCodeRelease
            $Release = $LatestCodeRelease.Release
            $ReleaseCode = $LatestCodeRelease.Code
        }
        $ReleaseTag = "code-$ReleaseCode"
        if ($Release.tag_name -cne $ReleaseTag -or $Release.draft -ne $false -or $Release.prerelease -ne $false) {
            throw "Unexpected or unpublished fork release for $ReleaseTag"
        }
        $Assets = @($Release.assets | Where-Object { $_.name -is [string] -and $_.name -ceq $BinaryName })
        if ($Assets.Count -ne 1 -or -not (Test-AssetSize $Assets[0].size)) {
            throw "Expected exactly one $BinaryName asset with a valid size in $ReleaseTag"
        }
        $ExpectedSize = $Assets[0].size
        $DownloadUrl = $Assets[0].browser_download_url
        if ($DownloadUrl -cne "https://github.com/$Repo/releases/download/$ReleaseTag/$BinaryName") {
            throw "Unexpected download identity for $BinaryName in $ReleaseTag"
        }
        $Version = ""
        # Code releases publish complete digests in their Release body.
        $ChecksumPattern = "(?m)^([0-9a-fA-F]{64})[ `t]+" + [regex]::Escape($BinaryName) + "`r?$"
        $ChecksumMatches = [regex]::Matches("$($Release.body)", $ChecksumPattern)
        if ($ChecksumMatches.Count -ne 1) {
            throw "Missing or invalid SHA256 for $BinaryName"
        }
        $ExpectedSha256 = $ChecksumMatches[0].Groups[1].Value.ToLowerInvariant()
    }
    if ($ReleaseTag) { Write-Host "Using release: $ReleaseTag" } else { Write-Host "Using version: $Version" }

    # Download next to the destination and move it into place only once the
    # checksum and any advertised size match, so a bad download never replaces
    # a working omp.
    Write-Host "Downloading $BinaryName..."
    $NewPath = New-StagedBinaryPath
    try {
        Invoke-WebRequest -Uri $DownloadUrl -OutFile $NewPath -TimeoutSec 900
        if ($null -ne $ExpectedSize) {
            $ActualSize = (Get-Item -LiteralPath $NewPath).Length
            if ($ActualSize -ne $ExpectedSize) {
                throw "Size mismatch for ${BinaryName}: expected $ExpectedSize, got $ActualSize"
            }
        }
        $ActualSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $NewPath).Hash.ToLowerInvariant()
        if ($ActualSha256 -ne $ExpectedSha256) {
            throw "Checksum mismatch for ${BinaryName}: expected $ExpectedSha256, got $ActualSha256"
        }
        Install-PreparedBinary -NewPath $NewPath -Version $Version -ReleaseCode $ReleaseCode
    } finally {
        Remove-Item -Force -LiteralPath $NewPath -ErrorAction SilentlyContinue
    }
}

function Remove-OmpPath {
    param([string]$Path)
    Write-Host "Removing $Path"
    try {
        Remove-Item -LiteralPath $Path -Recurse -Force
    } catch {
        throw "Could not remove ${Path}: $_`nClose any running omp sessions, then re-run the uninstall."
    }
}

# Remove what an update can leave beside launcher $Path: omp's self-update
# temporaries and backups (<name>.<timestamp>.<pid>[.<seq>].bak|.new|.patch,
# legacy <name>.bak and <name>.new, shims renamed aside by a takeover) and this
# script's .omp.download.exe.
function Remove-UpdateLeftovers {
    param([string]$Path)
    $dir = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) {
        return
    }
    $pattern = '^' + [regex]::Escape((Split-Path -Leaf $Path)) + '\.(?:\d+(?:\.\d+)*\.(?:bak|new(?:\.exe)?|patch)|bak|new)$'
    Get-ChildItem -LiteralPath $dir -Force |
        Where-Object { -not $_.PSIsContainer -and ($_.Name -match $pattern -or $_.Name -eq ".omp.download.exe") } |
        ForEach-Object { Remove-OmpPath $_.FullName }
}

# After a package manager removed omp, an omp.exe still in its launcher
# directory is the standalone binary omp's self-update installed there.
function Remove-TakenOverLauncher {
    param([string]$Dir)
    $exe = Join-Path $Dir "omp.exe"
    if ((Test-Path -LiteralPath $exe -PathType Leaf) -and
        -not ((Get-Item -LiteralPath $exe -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
        Remove-OmpPath $exe
    }
    foreach ($name in @("omp.exe", "omp", "omp.cmd", "omp.ps1", "omp.bat")) {
        Remove-UpdateLeftovers (Join-Path $Dir $name)
    }
}

function Remove-UserPathEntry {
    param([string]$Dir)
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    if (-not $userPath) {
        return
    }
    $target = $Dir.TrimEnd("\")
    $entries = $userPath -split ";"
    $kept = @($entries | Where-Object { $_.TrimEnd("\") -ne $target })
    if ($kept.Count -eq $entries.Count) {
        return
    }
    Write-Host "Removing $Dir from your user PATH"
    [Environment]::SetEnvironmentVariable("Path", ($kept -join ";"), "User")
}

# Remove the binary this script installs. The installer also creates
# $InstallDir and adds it to the user PATH; once nothing else lives there,
# undo both. Returns whether omp.exe was there.
function Uninstall-Binary {
    $exe = Join-Path $InstallDir "omp.exe"
    if ((Test-Path -LiteralPath $exe) -and
        (-not (Test-Path -LiteralPath $exe -PathType Leaf) -or
        ((Get-Item -LiteralPath $exe -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint))) {
        Write-Host "[WARN] Kept ${exe}: it is not an installer-owned regular binary; remove it with the tool that installed it." -ForegroundColor Yellow
        return $false
    }
    $found = Test-Path -LiteralPath $exe -PathType Leaf
    if ($found) {
        Remove-OmpPath $exe
    }
    Remove-UpdateLeftovers $exe
    if ($found -and (Test-Path -LiteralPath $InstallDir -PathType Container) -and
        -not (Get-ChildItem -LiteralPath $InstallDir -Force | Select-Object -First 1)) {
        Remove-OmpPath $InstallDir
    }
    if ($found -and -not (Test-Path -LiteralPath $InstallDir)) {
        Remove-UserPathEntry $InstallDir
    }
    return $found
}

# Remove the bun global package (what -Source installs). Returns whether it
# was installed.
function Uninstall-BunPackage {
    $bunRoot = if ($env:BUN_INSTALL) { $env:BUN_INSTALL } else { Join-Path $env:USERPROFILE ".bun" }
    $globalDir = if ($env:BUN_INSTALL_GLOBAL_DIR) { $env:BUN_INSTALL_GLOBAL_DIR } else { Join-Path $bunRoot "install\global" }
    if (-not (Test-Path -LiteralPath (Join-Path $globalDir "node_modules\$Package"))) {
        return $false
    }
    $bun = Get-Command bun -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $bunPath = if ($bun) { $bun.Source } else { Join-Path $bunRoot "bin\bun.exe" }
    if (-not (Test-Path -LiteralPath $bunPath)) {
        throw "Found $Package in bun's global packages ($globalDir), but bun is not available to remove it"
    }
    Write-Host "Removing the bun global package $Package..."
    Invoke-Native { & $bunPath remove -g $Package | Out-Host }
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to remove $Package with bun"
    }
    $binDir = if ($env:BUN_INSTALL_BIN) { $env:BUN_INSTALL_BIN } else { Join-Path $bunRoot "bin" }
    Remove-TakenOverLauncher $binDir
    return $true
}

# Remove an npm global install of the package. Returns whether there was one.
function Uninstall-NpmPackage {
    if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
        return $false
    }
    $npmRoot = Invoke-Native { npm root -g 2>$null } | Select-Object -First 1
    if (-not $npmRoot -or -not (Test-Path -LiteralPath (Join-Path "$npmRoot".Trim() $Package))) {
        return $false
    }
    $npmPrefix = Invoke-Native { npm prefix -g 2>$null } | Select-Object -First 1
    Write-Host "Removing the npm global package $Package..."
    Invoke-Native { npm uninstall -g $Package | Out-Host }
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to remove $Package with npm"
    }
    # npm puts Windows launchers directly in the global prefix.
    if ($npmPrefix) {
        Remove-TakenOverLauncher "$npmPrefix".Trim()
    }
    return $true
}

# Reject dangerous state roots before uninstalling anything for -Purge.
function Assert-SafeOmpState {
    $dirName = if ($env:PI_CONFIG_DIR) { $env:PI_CONFIG_DIR } else { ".omp" }
    $stateRoot = [System.IO.Path]::GetFullPath((Join-Path $env:USERPROFILE $dirName))
    if (-not (Test-Path -LiteralPath $stateRoot -PathType Container)) {
        return
    }
    # A PI_CONFIG_DIR of "." or ".." would otherwise name the profile directory
    # or one of its ancestors.
    $sep = [System.IO.Path]::DirectorySeparatorChar
    $homeFull = [System.IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd($sep) + $sep
    if ($homeFull.StartsWith($stateRoot.TrimEnd($sep) + $sep, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to delete omp's state at ${stateRoot}: it contains your profile directory (check PI_CONFIG_DIR)"
    }
    # Check intermediate junctions too: profile\link\profile can resolve to
    # the profile itself even though its lexical path looks like a child.
    $homeRoot = [System.IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd($sep)
    $cursor = $stateRoot
    while ($cursor -and $cursor.TrimEnd($sep) -ne $homeRoot) {
        $item = Get-Item -LiteralPath $cursor -Force
        if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
            throw "Refusing to purge linked state directory ${stateRoot}; remove the link explicitly instead."
        }
        $parent = Split-Path -Parent $cursor
        if ($parent -eq $cursor) { break }
        $cursor = $parent
    }
}

# Only -Purge deletes state; ordinary uninstall never consumes confirmation
# from stdin or destroys sessions, credentials and uncommitted worktrees.
function Remove-OmpState {
    $dirName = if ($env:PI_CONFIG_DIR) { $env:PI_CONFIG_DIR } else { ".omp" }
    $stateRoot = [System.IO.Path]::GetFullPath((Join-Path $env:USERPROFILE $dirName))
    if (-not (Test-Path -LiteralPath $stateRoot -PathType Container)) {
        return
    }

    if (-not $Purge) {
        Write-Host ""
        Write-Host "Kept omp's state (sessions, settings, credentials, caches, worktrees) in $stateRoot"
        Write-Host "To delete it as well, re-run with -Purge."
        return
    }

    Assert-SafeOmpState
    Remove-OmpPath $stateRoot
    Write-Host "[OK] Deleted omp's state" -ForegroundColor Green
}

function Uninstall-Omp {
    $removed = Uninstall-Binary
    if (Uninstall-BunPackage) {
        $removed = $true
    }
    if (Uninstall-NpmPackage) {
        $removed = $true
    }

    if ($removed) {
        Write-Host ""
        Write-Host "[OK] Uninstalled omp" -ForegroundColor Green
    } else {
        Write-Host "No omp install found in $InstallDir or in bun's or npm's global packages."
    }

    $Active = Get-Command omp -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($Active) {
        Write-Host "[WARN] 'omp' still resolves to $($Active.Source), which this script did not install; remove it with the tool that installed it." -ForegroundColor Yellow
    }

    Remove-OmpState
}

if ($Uninstall -or $Purge) {
    if ($Purge) { Assert-SafeOmpState }
    Uninstall-Omp
    return
}

# Default and bare -Ref installs stay on the fork binary path.
if ($Source -and -not $Ref) {
    $Ref = "dev"
}

if ($Source) {
    if (-not (Test-BunInstalled)) {
        Install-Bun
    }
    Assert-BunVersion $MinimumBunVersion
    Install-FromSource
} else {
    Install-Binary
}
