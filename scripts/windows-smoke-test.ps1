param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('installer', 'portable')]
  [string]$Mode,

  [Parameter(Mandatory = $true)]
  [string]$ArtifactPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not $env:RUNNER_TEMP) {
  throw 'RUNNER_TEMP must be set to a writable temporary directory.'
}

$logPath = Join-Path $env:RUNNER_TEMP "$Mode-smoke-test.log"
$markerPath = Join-Path $env:RUNNER_TEMP "$Mode-app-ready.json"
$temporaryPortable = Join-Path $env:RUNNER_TEMP (Split-Path -Leaf $ArtifactPath)
$packagePath = Join-Path $PSScriptRoot '..\package.json'
$package = Get-Content -LiteralPath $packagePath -Raw | ConvertFrom-Json
$productName = [string]$package.build.productName
$executableName = [string]$package.build.executableName
if (-not $executableName) { $executableName = $productName }
if (-not $productName -or -not $executableName) {
  throw "package.json must define build.productName and build.executableName (or omit executableName to use productName)."
}
$applicationExecutable = "$executableName.exe"
$defaultUserProgramsDirectory = Join-Path (Join-Path $env:LOCALAPPDATA 'Programs') $productName
$appId = [string]$package.build.appId
$uninstallRegistryPaths = @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
$applicationProcess = $null
$installerProcess = $null
$installerStarted = $false
$installationExecutable = $null

Start-Transcript -Path $logPath -Force | Out-Null

function Get-ObjectPropertyValue {
  param(
    [object]$Object,
    [string]$Name
  )

  $property = $Object.PSObject.Properties[$Name]
  if ($property) { return $property.Value }
  return $null
}

function Get-DisplayIconPath {
  param([string]$DisplayIcon)

  if (-not $DisplayIcon) { return $null }
  if ($DisplayIcon -match '^\s*"(?<path>[^"]+)"') {
    return $Matches.path
  }
  return ($DisplayIcon -replace ',\s*-?\d+$', '').Trim('"')
}

function Get-ApplicationUninstallEntries {
  $entries = @(
    foreach ($registryPath in $uninstallRegistryPaths) {
      Get-ItemProperty -Path $registryPath -ErrorAction SilentlyContinue |
        Where-Object {
          $displayName = Get-ObjectPropertyValue -Object $_ -Name 'DisplayName'
          $displayName -and $displayName -like "*$productName*"
        } |
        ForEach-Object {
          [pscustomobject]@{
            RegistryPath = $_.PSPath
            DisplayName = Get-ObjectPropertyValue -Object $_ -Name 'DisplayName'
            DisplayVersion = Get-ObjectPropertyValue -Object $_ -Name 'DisplayVersion'
            InstallLocation = Get-ObjectPropertyValue -Object $_ -Name 'InstallLocation'
            DisplayIcon = Get-ObjectPropertyValue -Object $_ -Name 'DisplayIcon'
            UninstallString = Get-ObjectPropertyValue -Object $_ -Name 'UninstallString'
            QuietUninstallString = Get-ObjectPropertyValue -Object $_ -Name 'QuietUninstallString'
          }
        }
    }
  )
  return $entries
}

function Get-ApplicationSearchRoots {
  $roots = @(
    (Join-Path $env:LOCALAPPDATA 'Programs'),
    $env:ProgramFiles,
    ${env:ProgramFiles(x86)}
  ) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) } |
    Select-Object -Unique
  return $roots
}

function Get-InstalledApplicationCandidates {
  param([object[]]$RegistryEntries = @())

  $candidateDirectories = @(
    foreach ($entry in $RegistryEntries) {
      if ($entry.InstallLocation -and (Test-Path -LiteralPath $entry.InstallLocation -PathType Container)) {
        $entry.InstallLocation
      }
      if ($entry.DisplayIcon) {
        $iconPath = Get-DisplayIconPath -DisplayIcon $entry.DisplayIcon
        if (Test-Path -LiteralPath $iconPath -PathType Leaf) {
          Split-Path -Parent $iconPath
        } elseif (Test-Path -LiteralPath $iconPath -PathType Container) {
          $iconPath
        }
      }
    }
  )

  $searchRoots = @(Get-ApplicationSearchRoots)
  $candidateFiles = @(
    foreach ($directory in ($candidateDirectories | Select-Object -Unique)) {
      Get-ChildItem -LiteralPath $directory `
        -Filter $applicationExecutable `
        -File `
        -Recurse `
        -Depth 4 `
        -ErrorAction SilentlyContinue
    }

    foreach ($root in $searchRoots) {
      Get-ChildItem -LiteralPath $root `
        -Filter $applicationExecutable `
        -File `
        -Recurse `
        -Depth 4 `
        -ErrorAction SilentlyContinue
    }
  )

  $uniqueCandidates = @{}
  foreach ($candidate in $candidateFiles) {
    $uniqueCandidates[$candidate.FullName] = $candidate
  }
  return @($uniqueCandidates.Values | Sort-Object FullName)
}

function Write-InstallationDiagnostics {
  param(
    [object]$ExitCode,
    [bool]$ProcessCompleted
  )

  Write-Host '--- NSIS installation diagnostics ---'
  Write-Host "Installer process completed: $ProcessCompleted"
  if ($null -eq $ExitCode) {
    Write-Host 'Installer exit code: unavailable (process did not complete).'
  } else {
    Write-Host "Installer exit code: $ExitCode"
  }
  Write-Host "Configured product name: $productName"
  Write-Host "Configured executable name: $applicationExecutable"
  Write-Host "Expected default per-user directory (fallback only): $defaultUserProgramsDirectory"
  if ($appId) {
    Write-Host "Configured appId: $appId"
  }

  $entries = @(Get-ApplicationUninstallEntries)
  Write-Host 'Matching uninstall registry entries (HKCU and HKLM):'
  if ($entries.Count -eq 0) {
    Write-Host 'No matching uninstall entries found.'
  } else {
    $entries | Format-List | Out-String | Write-Host
  }

  if (Test-Path -LiteralPath $defaultUserProgramsDirectory -PathType Container) {
    Write-Host "Default per-user candidate directory contents: $defaultUserProgramsDirectory"
    Get-ChildItem -LiteralPath $defaultUserProgramsDirectory -Force -Recurse -Depth 3 -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty FullName |
      Write-Host
  } else {
    Write-Host "Default per-user candidate directory does not exist: $defaultUserProgramsDirectory"
  }

  foreach ($entry in $entries) {
    $iconPath = Get-DisplayIconPath -DisplayIcon $entry.DisplayIcon
    $registeredDirectories = @(
      $entry.InstallLocation
      if ($iconPath -and (Test-Path -LiteralPath $iconPath -PathType Leaf)) {
        Split-Path -Parent $iconPath
      }
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) } |
      Select-Object -Unique
    foreach ($registeredDirectory in $registeredDirectories) {
      Write-Host "Registered installation directory contents: $registeredDirectory"
      Get-ChildItem -LiteralPath $registeredDirectory -Force -Recurse -Depth 2 -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty FullName |
        Write-Host
    }
  }

  $roots = @(Get-ApplicationSearchRoots)
  $executableMatches = @(
    foreach ($root in $roots) {
      Write-Host "Searching targeted install root (maximum depth 4): $root"
      $relevantDirectories = @(
        Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue |
          Where-Object { $_.Name -like "*$productName*" }
      )
      if ($relevantDirectories.Count -gt 0) {
        Write-Host 'Relevant application directories:'
        $relevantDirectories | Select-Object -ExpandProperty FullName | Write-Host
      }
      Get-ChildItem -LiteralPath $root `
        -Filter $applicationExecutable `
        -File `
        -Recurse `
        -Depth 4 `
        -ErrorAction SilentlyContinue
    }
  ) | Sort-Object FullName -Unique
  if ($executableMatches.Count -eq 0) {
    Write-Host "No '$applicationExecutable' was found under the standard per-user or per-machine program roots."
  } else {
    Write-Host 'Matching application executables under standard program roots:'
    $executableMatches | Select-Object -ExpandProperty FullName | Write-Host
  }

  foreach ($entry in $entries) {
    if ($entry.InstallLocation -and (Test-Path -LiteralPath $entry.InstallLocation -PathType Container)) {
      $otherExecutables = @(
        Get-ChildItem -LiteralPath $entry.InstallLocation `
          -Filter '*.exe' `
          -File `
          -Recurse `
          -Depth 3 `
          -ErrorAction SilentlyContinue
      )
      Write-Host "Executable files registered under '$($entry.InstallLocation)':"
      if ($otherExecutables.Count -eq 0) {
        Write-Host 'No executable files found.'
      } else {
        $otherExecutables | Select-Object -ExpandProperty FullName | Write-Host
      }
    }
  }
  Write-Host '--- End NSIS installation diagnostics ---'
}

function Stop-SmokeTestProcess {
  param([System.Diagnostics.Process]$Process)

  if (-not $Process) { return }
  $Process.Refresh()
  if ($Process.HasExited) { return }
  if ($Process.CloseMainWindow() -and $Process.WaitForExit(5000)) { return }

  Write-Host "Closing remaining test process tree (PID $($Process.Id))."
  & taskkill.exe /PID $Process.Id /T /F | Out-String | Write-Host
  if (-not $Process.WaitForExit(5000)) {
    Stop-Process -Id $Process.Id -Force -ErrorAction Stop
    if (-not $Process.WaitForExit(5000)) {
      throw "Could not terminate smoke-test process PID $($Process.Id)."
    }
  }
}

function Start-And-VerifyApplication {
  param([string]$Path)

  Remove-Item -LiteralPath $markerPath -Force -ErrorAction SilentlyContinue
  $previousMarker = $env:GHR_SMOKE_TEST_READY_FILE
  try {
    $env:GHR_SMOKE_TEST_READY_FILE = $markerPath
    $script:applicationProcess = Start-Process -FilePath $Path -PassThru
  } finally {
    if ($null -eq $previousMarker) {
      Remove-Item Env:GHR_SMOKE_TEST_READY_FILE -ErrorAction SilentlyContinue
    } else {
      $env:GHR_SMOKE_TEST_READY_FILE = $previousMarker
    }
  }

  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    $script:applicationProcess.Refresh()
    if ($script:applicationProcess.HasExited) {
      throw "Application process exited during startup with code $($script:applicationProcess.ExitCode)."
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
  Start-Sleep -Seconds 5
  $script:applicationProcess.Refresh()
  if ($script:applicationProcess.HasExited) {
    throw "Application exited after renderer readiness with code $($script:applicationProcess.ExitCode)."
  }
  Write-Host "Application renderer reported ready at $($marker.url); process remained alive for five additional seconds."
}

try {
  if (-not (Test-Path -LiteralPath $ArtifactPath -PathType Leaf)) {
    throw "Release artifact not found: $ArtifactPath"
  }
  $artifact = Get-Item -LiteralPath $ArtifactPath
  if ($artifact.Length -lt 1MB) { throw "Release artifact is unexpectedly small: $($artifact.Length) bytes." }
  Write-Host "Testing $Mode artifact: $($artifact.FullName)"
  Write-Host "Configured electron-builder install mode: perMachine=$($package.build.nsis.perMachine), oneClick=$($package.build.nsis.oneClick)"

  if ($Mode -eq 'installer') {
    if ($artifact.Name -notmatch 'Setup.*\.exe$') { throw "Expected an NSIS Setup executable, got '$($artifact.Name)'." }

    $existingEntries = @(Get-ApplicationUninstallEntries)
    $existingApplications = @(Get-InstalledApplicationCandidates -RegistryEntries $existingEntries)
    if ($existingEntries.Count -gt 0 -or $existingApplications.Count -gt 0) {
      throw "Expected a clean runner, but found an existing Git History Rewriter installation. Inspect the installer log for registry entries and executable paths."
    }

    Write-Host 'Starting NSIS installer silently with electron-builder configured default per-user location.'
    $installerStarted = $true
    try {
      $installerProcess = Start-Process -FilePath $artifact.FullName -ArgumentList '/S' -PassThru
    } catch {
      Write-Host "Could not start the NSIS installer: $($_.Exception.Message)"
      Write-InstallationDiagnostics -ExitCode $null -ProcessCompleted $false
      throw
    }
    $installerCompleted = $installerProcess.WaitForExit(300000)
    $installerProcess.Refresh()
    $installerExitCode = $null
    if ($installerCompleted) {
      $installerExitCode = $installerProcess.ExitCode
    }
    Write-InstallationDiagnostics -ExitCode $installerExitCode -ProcessCompleted $installerCompleted
    if (-not $installerCompleted) {
      throw 'Silent NSIS installer did not complete within five minutes.'
    }
    if ($installerExitCode -ne 0) {
      throw "Silent NSIS installer exited with code $installerExitCode."
    }

    $registryEntries = @(Get-ApplicationUninstallEntries)
    $applicationCandidates = @(Get-InstalledApplicationCandidates -RegistryEntries $registryEntries)
    if ($applicationCandidates.Count -eq 0) {
      throw "NSIS returned exit code 0, but '$applicationExecutable' was not found from uninstall registry metadata or within the targeted standard program roots. See the installation diagnostics above."
    }
    if ($applicationCandidates.Count -gt 1) {
      $candidatePaths = $applicationCandidates | Select-Object -ExpandProperty FullName
      throw "Found multiple '$applicationExecutable' files; refusing an ambiguous launch:`n$($candidatePaths -join "`n")"
    }

    $script:installationExecutable = $applicationCandidates[0].FullName
    Write-Host "Discovered installed application from verified installation state: $script:installationExecutable"
    Start-And-VerifyApplication -Path $script:installationExecutable
  } else {
    if ($artifact.Name -notmatch 'Portable.*\.exe$') { throw "Expected a Portable executable, got '$($artifact.Name)'." }
    $existingEntries = @(Get-ApplicationUninstallEntries)
    $existingApplications = @(Get-InstalledApplicationCandidates -RegistryEntries $existingEntries)
    if ($existingEntries.Count -gt 0 -or $existingApplications.Count -gt 0) {
      throw 'Expected a clean runner, but an installed Git History Rewriter was found before the portable test.'
    }

    Copy-Item -LiteralPath $artifact.FullName -Destination $temporaryPortable -Force
    Start-And-VerifyApplication -Path $temporaryPortable
    $newEntries = @(Get-ApplicationUninstallEntries)
    $newApplications = @(Get-InstalledApplicationCandidates -RegistryEntries $newEntries)
    if ($newEntries.Count -gt 0 -or $newApplications.Count -gt 0) {
      throw 'Portable launch unexpectedly registered or installed the application.'
    }
  }

  Write-Host "$Mode application smoke test passed."
} finally {
  if ($installerProcess) {
    $installerProcess.Refresh()
    if (-not $installerProcess.HasExited) {
      Stop-SmokeTestProcess -Process $installerProcess
    }
  }
  Stop-SmokeTestProcess -Process $applicationProcess

  if ($Mode -eq 'installer' -and $installerStarted -and $installationExecutable) {
    $installDirectory = Split-Path -Parent $installationExecutable
    $uninstallEntry = @(Get-ApplicationUninstallEntries |
      Where-Object { $_.InstallLocation -eq $installDirectory } |
      Select-Object -First 1)
    if ($uninstallEntry.Count -gt 0 -and $uninstallEntry[0].QuietUninstallString -match '^\s*"(?<path>[^"]+)"(?<arguments>.*)$') {
      $uninstallerPath = $Matches.path
      $uninstallerArguments = $Matches.arguments.Trim()
      if (-not (Test-Path -LiteralPath $uninstallerPath -PathType Leaf)) {
        Write-Warning "Registered uninstaller was not found: $uninstallerPath"
      } else {
        try {
          $uninstallProcess = Start-Process -FilePath $uninstallerPath -ArgumentList $uninstallerArguments -Wait -PassThru
          if ($uninstallProcess.ExitCode -ne 0) {
            Write-Warning "Uninstaller exited with code $($uninstallProcess.ExitCode); leaving the installation for runner teardown."
          }
        } catch {
          Write-Warning "Could not run the registered uninstaller: $($_.Exception.Message)"
        }
      }
    } else {
      Write-Warning "Could not resolve a quiet uninstaller from registry metadata for '$installDirectory'; leaving the installation for runner teardown."
    }
  }
  Remove-Item -LiteralPath $temporaryPortable, $markerPath -Force -ErrorAction SilentlyContinue
  Stop-Transcript | Out-Null
}
