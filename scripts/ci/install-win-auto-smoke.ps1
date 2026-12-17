[CmdletBinding()]
param(
  [ValidateSet('install', 'status', 'run-now', 'uninstall')]
  [string]$Action = 'install',
  [string]$RepoUrl = '',
  [string]$BaseDir = '',
  [ValidateRange(1, 60)]
  [int]$IntervalMinutes = 3,
  [ValidateRange(0, 1048576)]
  [int]$DeferGpuMiB = 2048,
  [string]$TaskName = 'AGYStudioWinAutoSmoke',
  [switch]$Purge,
  [switch]$Foreground
)

$ErrorActionPreference = 'Stop'

function Resolve-BaseDirPath([string]$ExplicitDir) {
  if ($ExplicitDir) { return [System.IO.Path]::GetFullPath($ExplicitDir) }
  if ($env:AGY_WIN_AUTO_SMOKE_DIR) { return [System.IO.Path]::GetFullPath($env:AGY_WIN_AUTO_SMOKE_DIR) }
  $localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE 'AppData\Local' }
  return [System.IO.Path]::GetFullPath((Join-Path $localAppData 'agy-studio-auto-smoke'))
}

function Get-NodeMajor([string]$BinPath) {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $ver = & $BinPath -p "process.versions.node.split('.')[0]" 2>$null
    if ($LASTEXITCODE -eq 0 -and $ver -match '^\d+$') { return [int]$ver }
  } catch {} finally {
    $ErrorActionPreference = $prevEap
  }
  return 0
}

function Resolve-Node22 {
  $candidates = New-Object System.Collections.Generic.List[string]
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { $candidates.Add($cmd.Source) }
  if ($env:ProgramFiles) { $candidates.Add((Join-Path $env:ProgramFiles 'nodejs\node.exe')) }
  if (${env:ProgramFiles(x86)}) { $candidates.Add((Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe')) }
  if ($env:LOCALAPPDATA) {
    $candidates.Add((Join-Path $env:LOCALAPPDATA 'Volta\bin\node.exe'))
    $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'))
  }
  if ($env:NVM_SYMLINK) { $candidates.Add((Join-Path $env:NVM_SYMLINK 'node.exe')) }
  if ($env:APPDATA) {
    Get-ChildItem -Path (Join-Path $env:APPDATA 'nvm\*\node.exe') -ErrorAction SilentlyContinue | ForEach-Object { $candidates.Add($_.FullName) }
    Get-ChildItem -Path (Join-Path $env:APPDATA 'fnm\node-versions\*\installation\node.exe') -ErrorAction SilentlyContinue | ForEach-Object { $candidates.Add($_.FullName) }
  }
  $seen = @{}
  foreach ($cand in $candidates) {
    if (-not $cand -or $seen.ContainsKey($cand)) { continue }
    $seen[$cand] = $true
    if ((Test-Path -LiteralPath $cand -PathType Leaf) -and ((Get-NodeMajor $cand) -ge 22)) {
      return $cand
    }
  }
  throw 'Node.js >= 22 is required. Install Node 22+ before registering AGYStudioWinAutoSmoke.'
}

function Resolve-StableNode([string]$NodeBin, [string]$RepoRoot) {
  $winSvcPath = Join-Path $RepoRoot 'core\daemon\win-service.mjs'
  if (-not (Test-Path -LiteralPath $winSvcPath -PathType Leaf)) { return $NodeBin }
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $out = & $NodeBin -e "import { pathToFileURL } from 'node:url'; const m = await import(pathToFileURL(process.argv[1]).href); console.log(m.stableWinNodePath(process.execPath));" $winSvcPath 2>$null
    if ($LASTEXITCODE -eq 0 -and $out) {
      $resolved = ($out | Select-Object -First 1).Trim()
      if ($resolved -and (Test-Path -LiteralPath $resolved -PathType Leaf)) { return $resolved }
    }
  } catch {} finally {
    $ErrorActionPreference = $prevEap
  }
  return $NodeBin
}

function Invoke-Native([string]$Label, [string]$Exe, [string[]]$CmdArgs) {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $Exe @CmdArgs
    $rc = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
  }
  if ($rc -ne 0) { throw "$Label failed with exit code $rc." }
}

function Resolve-GitRepoUrl([string]$ExplicitUrl, [string]$RepoRoot) {
  if ($ExplicitUrl) { return $ExplicitUrl.Trim() }
  if ($env:AGY_STUDIO_REPO_URL) { return $env:AGY_STUDIO_REPO_URL.Trim() }
  $gitCmd = Get-Command git -ErrorAction SilentlyContinue
  if ($gitCmd -and (Test-Path -LiteralPath (Join-Path $RepoRoot '.git'))) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      $originUrl = & $gitCmd.Source -C $RepoRoot remote get-url origin 2>$null
      if ($LASTEXITCODE -eq 0 -and $originUrl) { return $originUrl.Trim() }
    } catch {} finally {
      $ErrorActionPreference = $prevEap
    }
  }
  return 'https://github.com/LiWithDream/agy-studio.git'
}

function Resolve-RunnerScript([string]$RepoDir, [string]$FallbackScript) {
  $repoScript = Join-Path $RepoDir 'scripts\ci\win-auto-smoke.mjs'
  if (Test-Path -LiteralPath $repoScript -PathType Leaf) { return $repoScript }
  if (Test-Path -LiteralPath $FallbackScript -PathType Leaf) { return $FallbackScript }
  return ''
}

$RepoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$ResolvedBaseDir = Resolve-BaseDirPath $BaseDir
$RepoDir = Join-Path $ResolvedBaseDir 'repo'
$ConfigPath = Join-Path $ResolvedBaseDir 'config.json'
$ManagedMarkerPath = Join-Path $ResolvedBaseDir '.agy-auto-smoke-managed'
$FallbackRunner = Join-Path $PSScriptRoot 'win-auto-smoke.mjs'
$TargetRunner = Join-Path $RepoDir 'scripts\ci\win-auto-smoke.mjs'

switch ($Action) {
  'status' {
    Write-Output "=== Scheduled Task: $TaskName ==="
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      & schtasks.exe /Query /TN $TaskName /FO LIST 2>$null
      if ($LASTEXITCODE -ne 0) { Write-Output "Task '$TaskName' is not registered." }
    } finally {
      $ErrorActionPreference = $prevEap
    }

    Write-Output "`n=== Auto-Smoke State ($ResolvedBaseDir) ==="
    $script = Resolve-RunnerScript $RepoDir $FallbackRunner
    if ($script) {
      $nodeBin = Resolve-Node22
      & $nodeBin $script status --base-dir $ResolvedBaseDir
    } else {
      Write-Output "Runner script not found."
    }

    $logPath = Join-Path $ResolvedBaseDir 'auto-smoke.log'
    if (Test-Path -LiteralPath $logPath -PathType Leaf) {
      Write-Output "`n=== Recent Log (last 20 lines) ==="
      Get-Content -LiteralPath $logPath -Tail 20
    }
  }

  'run-now' {
    if ($Foreground) {
      $nodeBin = Resolve-Node22
      $script = Resolve-RunnerScript $RepoDir $FallbackRunner
      if (-not $script) { throw "Runner script not found at $TargetRunner" }
      Invoke-Native 'win-auto-smoke tick' $nodeBin @($script, 'tick', '--base-dir', $ResolvedBaseDir)
    } else {
      Invoke-Native "schtasks /Run $TaskName" 'schtasks.exe' @('/Run', '/TN', $TaskName)
      Write-Output "Triggered silent background task '$TaskName'. Check logs with: -Action status"
    }
  }

  'uninstall' {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      & schtasks.exe /End /TN $TaskName 2>&1 | Out-Null
      & schtasks.exe /Delete /F /TN $TaskName 2>&1 | Out-Null
      $deleted = ($LASTEXITCODE -eq 0)
    } finally {
      $ErrorActionPreference = $prevEap
    }
    if ($deleted) {
      Write-Output "Removed scheduled task '$TaskName'."
    } else {
      Write-Output "Scheduled task '$TaskName' was not registered."
    }
    if ($Purge -and (Test-Path -LiteralPath $ResolvedBaseDir)) {
      if (-not (Test-Path -LiteralPath $ManagedMarkerPath -PathType Leaf)) {
        throw "Refusing to purge '$ResolvedBaseDir': missing managed marker '$ManagedMarkerPath'."
      }
      if (Test-Path -LiteralPath (Join-Path $RepoDir '.git') -PathType Leaf) {
        throw "Refusing to purge '$ResolvedBaseDir': '$RepoDir' is a linked worktree."
      }
      Remove-Item -LiteralPath $ResolvedBaseDir -Recurse -Force
      Write-Output "Purged auto-smoke directory '$ResolvedBaseDir' (personal repo and AGYStudioDaemon untouched)."
    }
  }

  'install' {
    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if (-not $gitCmd) { throw 'git is required. Install via: winget install Git.Git' }
    $nodeBin = Resolve-Node22
    $stableNode = Resolve-StableNode $nodeBin $RepoRoot
    $effectiveRepoUrl = Resolve-GitRepoUrl $RepoUrl $RepoRoot

    $ghCmd = Get-Command gh -ErrorAction SilentlyContinue
    if (-not $ghCmd) {
      Write-Warning "GitHub CLI ('gh') was not found on PATH. smoke/win32 Commit Status reporting requires 'gh auth login'."
    } else {
      $prevEap = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        & $ghCmd.Source auth status 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) {
          Write-Warning "GitHub CLI ('gh') is not authenticated. Run 'gh auth login' so smoke/win32 can be stamped automatically."
        }
      } finally {
        $ErrorActionPreference = $prevEap
      }
    }

    if (Test-Path -LiteralPath $ResolvedBaseDir) {
      if (-not (Test-Path -LiteralPath $ManagedMarkerPath -PathType Leaf)) {
        $existingItem = Get-ChildItem -LiteralPath $ResolvedBaseDir -Force | Select-Object -First 1
        if ($existingItem) {
          throw "Refusing to install into non-empty unmanaged directory '$ResolvedBaseDir'. Choose a dedicated directory or clean it manually."
        }
      }
    } else {
      New-Item -ItemType Directory -Path $ResolvedBaseDir -Force | Out-Null
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)

    $cfg = [ordered]@{
      repoUrl = $effectiveRepoUrl
      remote = 'origin'
      intervalMinutes = $IntervalMinutes
      deferGpuComputeMiB = $DeferGpuMiB
      allowReleaseBranches = $true
    }
    if (Test-Path -LiteralPath $ConfigPath -PathType Leaf) {
      try {
        $existing = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
        if ($existing) {
          foreach ($prop in $existing.PSObject.Properties) {
            if ($prop.Name -eq 'repoUrl' -and $PSBoundParameters.ContainsKey('RepoUrl')) { continue }
            if ($prop.Name -eq 'intervalMinutes' -and $PSBoundParameters.ContainsKey('IntervalMinutes')) { continue }
            if ($prop.Name -eq 'deferGpuComputeMiB' -and $PSBoundParameters.ContainsKey('DeferGpuMiB')) { continue }
            $cfg[$prop.Name] = $prop.Value
          }
        }
      } catch {
        Write-Warning "Existing config.json could not be parsed; rewriting cleanly."
      }
    }

    $repoGitPath = Join-Path $RepoDir '.git'
    if (Test-Path -LiteralPath $repoGitPath -PathType Leaf) {
      throw "Refusing to reuse '$RepoDir': expected a standalone clone, found linked worktree."
    }
    if (Test-Path -LiteralPath $repoGitPath -PathType Container) {
      $prevEap = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        $existingOrigin = (& $gitCmd.Source -C $RepoDir remote get-url origin 2>$null | Select-Object -First 1)
        $originRc = $LASTEXITCODE
      } finally {
        $ErrorActionPreference = $prevEap
      }
      if ($originRc -ne 0 -or [string]::IsNullOrWhiteSpace($existingOrigin)) {
        throw "Existing clone in '$RepoDir' has no valid 'origin' remote. Run -Action uninstall -Purge first, or fix its remote."
      }
      $existingOrigin = $existingOrigin.Trim()
      if ($existingOrigin -ne $cfg.repoUrl) {
        throw "Existing clone remote '$existingOrigin' in '$RepoDir' does not match target repoUrl '$($cfg.repoUrl)'. Run -Action uninstall -Purge first, or pass matching -RepoUrl."
      }
    } else {
      Write-Output "Initializing clean standalone clone at $RepoDir..."
      $prevPrompt = $env:GIT_TERMINAL_PROMPT
      $env:GIT_TERMINAL_PROMPT = '0'
      try {
        Invoke-Native 'git clone' $gitCmd.Source @('clone', '--no-checkout', $cfg.repoUrl, $RepoDir)
        Invoke-Native 'git fetch main' $gitCmd.Source @('-C', $RepoDir, 'fetch', 'origin', 'refs/heads/main:refs/remotes/origin/main')
        Invoke-Native 'git checkout main' $gitCmd.Source @('-C', $RepoDir, 'checkout', '--detach', '--force', 'refs/remotes/origin/main')
      } finally {
        if ($null -eq $prevPrompt) { Remove-Item Env:GIT_TERMINAL_PROMPT -ErrorAction SilentlyContinue }
        else { $env:GIT_TERMINAL_PROMPT = $prevPrompt }
      }
    }

    $markerPayload = ([ordered]@{ schema = 1; taskName = $TaskName; repoDir = $RepoDir; updatedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress) + "`n"
    [System.IO.File]::WriteAllText($ManagedMarkerPath, $markerPayload, $utf8NoBom)

    [System.IO.File]::WriteAllText($ConfigPath, (($cfg | ConvertTo-Json -Depth 6) + "`n"), $utf8NoBom)

    if (-not (Test-Path -LiteralPath $TargetRunner -PathType Leaf)) {
      throw "Scheduled runner entrypoint '$TargetRunner' is missing on the cloned branch. Push/merge scripts/ci/win-auto-smoke.mjs to main first."
    }

    $tmpXml = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-auto-smoke-$PID-$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()).xml")
    try {
      Invoke-Native 'print-task-xml' $stableNode @(
        $TargetRunner, 'print-task-xml',
        '--base-dir', $ResolvedBaseDir,
        '--node-path', $stableNode,
        '--script-path', $TargetRunner,
        '--interval', "$($cfg.intervalMinutes)",
        '--out-xml', $tmpXml
      )
      Invoke-Native "schtasks /Create $TaskName" 'schtasks.exe' @('/Create', '/F', '/TN', $TaskName, '/XML', $tmpXml)
    } finally {
      Remove-Item -LiteralPath $tmpXml -Force -ErrorAction SilentlyContinue
    }

    Write-Output @"
Installed silent Windows auto-smoke task '$TaskName'.
  BaseDir         : $ResolvedBaseDir
  RepoClone       : $RepoDir
  Node            : $stableNode
  IntervalMinutes : $($cfg.intervalMinutes)
  DeferGpuMiB     : $($cfg.deferGpuComputeMiB)

Commands:
  Status    : powershell -NoProfile -ExecutionPolicy Bypass -File "$PSCommandPath" -Action status
  Run once  : powershell -NoProfile -ExecutionPolicy Bypass -File "$PSCommandPath" -Action run-now
  Uninstall : powershell -NoProfile -ExecutionPolicy Bypass -File "$PSCommandPath" -Action uninstall -Purge
"@
  }
}
