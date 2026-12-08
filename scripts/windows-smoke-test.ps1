param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('installer', 'portable')]
  [string]$Mode,

  [Parameter(Mandatory = $true)]
  [string]$ArtifactPath
)

$ErrorActionPreference = 'Stop'
$logPath = Join-Path $env:RUNNER_TEMP "$Mode-smoke-test.log"
$installDirectory = Join-Path $env:RUNNER_TEMP 'GHR-Installer-SmokeTest'
$markerPath = Join-Path $env:RUNNER_TEMP "$Mode-app-ready.json"
$temporaryPortable = Join-Path $env:RUNNER_TEMP (Split-Path -Leaf $ArtifactPath)
$appProcess = $null
$installerProcess = $null

Start-Transcript -Path $logPath -Force | Out-Null

function Stop-SmokeTestProcess {
  param([System.Diagnostics.Process]$Process)

  if (-not $Process -or $Process.HasExited) { return }
  if ($Process.CloseMainWindow() -and $Process.WaitForExit(5000)) { return }
  & taskkill.exe /PID $Process.Id /T /F | Out-String | Write-Host
  $Process.WaitForExit(5000)
}

function Start-And-VerifyApplication {
  param([string]$Path)

  Remove-Item -LiteralPath $markerPath -Force -ErrorAction SilentlyContinue
  $previousMarker = $env:GHR_SMOKE_TEST_READY_FILE
  try {
    $env:GHR_SMOKE_TEST_READY_FILE = $markerPath
    $script:appProcess = Start-Process -FilePath $Path -PassThru
  } finally {
    if ($null -eq $previousMarker) {
      Remove-Item Env:GHR_SMOKE_TEST_READY_FILE -ErrorAction SilentlyContinue
    } else {
      $env:GHR_SMOKE_TEST_READY_FILE = $previousMarker
    }
  }

  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    if ($script:appProcess.HasExited) {
      throw "Application process exited during startup with code $($script:appProcess.ExitCode)."
    }
    if (Test-Path -LiteralPath $markerPath -PathType Leaf) { break }
    Start-Sleep -Milliseconds 250
  }
  if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) {
    throw "Application did not signal renderer readiness within 30 seconds."
  }
  $marker = Get-Content -LiteralPath $markerPath -Raw | ConvertFrom-Json
  if ($marker.status -ne 'ready' -or -not $marker.url) {
    throw "Application readiness marker is invalid: $($marker | ConvertTo-Json -Compress)"
  }
  Write-Host "Application renderer reported ready at $($marker.url)"
}

try {
  if (-not (Test-Path -LiteralPath $ArtifactPath -PathType Leaf)) {
    throw "Release artifact not found: $ArtifactPath"
  }
  $artifact = Get-Item -LiteralPath $ArtifactPath
  if ($artifact.Length -lt 1MB) { throw "Release artifact is unexpectedly small: $($artifact.Length) bytes." }
  Write-Host "Testing $Mode artifact: $($artifact.FullName)"

  if ($Mode -eq 'installer') {
    if ($artifact.Name -notmatch 'Setup.*\.exe$') { throw "Expected an NSIS Setup executable, got '$($artifact.Name)'." }
    if (Test-Path -LiteralPath $installDirectory) {
      throw "Expected fresh runner, but installation directory already exists: $installDirectory"
    }
    Write-Host "Installing to explicit per-user test directory: $installDirectory"
    $installerProcess = Start-Process -FilePath $artifact.FullName -ArgumentList @('/S', "/D=$installDirectory") -Wait -PassThru
    Write-Host "Silent NSIS installer exit code: $($installerProcess.ExitCode)"
    if ($installerProcess.ExitCode -ne 0) {
      throw "Silent NSIS installer exited with code $($installerProcess.ExitCode)."
    }
    $applicationCandidates = @()
    if (Test-Path -LiteralPath $installDirectory -PathType Container) {
      $applicationCandidates = @(
        Get-ChildItem -LiteralPath $installDirectory `
          -Filter 'Git History Rewriter.exe' `
          -File `
          -Recurse `
          -Depth 3 `
          -ErrorAction SilentlyContinue
      )
    }
    if ($applicationCandidates.Count -ne 1) {
      if (Test-Path -LiteralPath $installDirectory -PathType Container) {
        Write-Host 'Installation directory contents:'
        Get-ChildItem -LiteralPath $installDirectory -Force -Recurse -Depth 3 |
          Select-Object -ExpandProperty FullName |
          Write-Host
      } else {
        Write-Host "Requested installation directory was not created: $installDirectory"
      }
      throw "Expected exactly one installed 'Git History Rewriter.exe' under '$installDirectory'; found $($applicationCandidates.Count)."
    }
    Start-And-VerifyApplication -Path $applicationCandidates[0].FullName
  } else {
    if ($artifact.Name -notmatch 'Portable.*\.exe$') { throw "Expected a Portable executable, got '$($artifact.Name)'." }
    if (Test-Path -LiteralPath $installDirectory) {
      throw "Expected fresh runner, but installer smoke-test directory already exists: $installDirectory"
    }
    Copy-Item -LiteralPath $artifact.FullName -Destination $temporaryPortable -Force
    Start-And-VerifyApplication -Path $temporaryPortable
    if (Test-Path -LiteralPath $installDirectory) {
      throw "Portable launch unexpectedly created an installer smoke-test directory at $installDirectory"
    }
  }

  Write-Host "$Mode application smoke test passed."
} finally {
  Stop-SmokeTestProcess -Process $appProcess

  if ($Mode -eq 'installer' -and (Test-Path -LiteralPath $installDirectory)) {
    $uninstaller = Get-ChildItem -LiteralPath $installDirectory -Filter 'Uninstall*.exe' -File -Recurse |
      Select-Object -First 1
    if ($uninstaller) {
      $uninstallProcess = Start-Process -FilePath $uninstaller.FullName -ArgumentList '/S' -Wait -PassThru
      if ($uninstallProcess.ExitCode -ne 0) {
        Write-Warning "Uninstaller exited with code $($uninstallProcess.ExitCode); removing runner-only test installation."
      }
    }
    Remove-Item -LiteralPath $installDirectory -Recurse -Force -ErrorAction SilentlyContinue
  }

  Remove-Item -LiteralPath $temporaryPortable, $markerPath -Force -ErrorAction SilentlyContinue
  Stop-Transcript | Out-Null
}
