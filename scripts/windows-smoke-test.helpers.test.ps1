$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. "$PSScriptRoot\windows-smoke-test.helpers.ps1"

function Assert-True {
  param(
    [bool]$Condition,
    [string]$Message
  )

  if (-not $Condition) { throw $Message }
}

function Assert-Throws {
  param(
    [scriptblock]$Action,
    [string]$MessagePattern
  )

  $thrown = $false
  try {
    & $Action
  } catch {
    $thrown = $true
    if ($_.Exception.Message -notmatch $MessagePattern) { throw }
  }
  if (-not $thrown) { throw "Expected an exception matching '$MessagePattern'." }
}

$testRoot = Join-Path ([IO.Path]::GetTempPath()) "GHR smoke helper tests $([guid]::NewGuid().ToString('N'))"
$firstDirectory = Join-Path $testRoot 'first install with spaces'
$secondDirectory = Join-Path $testRoot 'second install with spaces'
$executableName = 'Git History Rewriter.exe'
$firstExecutable = Join-Path $firstDirectory $executableName
$secondExecutable = Join-Path $secondDirectory $executableName

try {
  New-Item -ItemType Directory -Path $firstDirectory, $secondDirectory -Force | Out-Null
  Set-Content -LiteralPath $firstExecutable -Value 'test executable'
  Set-Content -LiteralPath $secondExecutable -Value 'test executable'

  Assert-True ((Get-DisplayIconPath -DisplayIcon "`"$firstExecutable`",0") -eq $firstExecutable) `
    'Quoted DisplayIcon with icon index was not parsed correctly.'
  Assert-True ((Get-DisplayIconPath -DisplayIcon "$firstExecutable,0") -eq $firstExecutable) `
    'Unquoted DisplayIcon with icon index and spaces was not parsed correctly.'
  $uninstallParts = Get-UninstallCommandParts -UninstallCommand "`"$firstDirectory\Uninstall Git History Rewriter.exe`" /currentuser /S"
  Assert-True ($uninstallParts.Path -eq "$firstDirectory\Uninstall Git History Rewriter.exe") `
    'Quiet uninstall executable path with spaces was not parsed correctly.'
  Assert-True ($uninstallParts.Arguments -eq '/currentuser /S') `
    'Quiet uninstall arguments were not parsed correctly.'

  $singleEntry = [pscustomobject]@{
    DisplayIcon = "`"$firstExecutable`",0"
    UninstallString = "`"$firstDirectory\Uninstall Git History Rewriter.exe`" /currentuser"
    QuietUninstallString = "`"$firstDirectory\Uninstall Git History Rewriter.exe`" /currentuser /S"
  }
  $singleDirectories = @(Get-RegisteredInstallDirectories -RegistryEntries @($singleEntry))
  Assert-True ($singleDirectories.Count -eq 1 -and $singleDirectories[0] -eq [IO.Path]::GetFullPath($firstDirectory)) `
    'A single registry entry without InstallLocation did not resolve through DisplayIcon/uninstall metadata.'

  $secondEntry = [pscustomobject]@{
    InstallLocation = $secondDirectory
    DisplayIcon = "$secondExecutable,0"
  }
  $multipleEntries = @(Get-RegisteredInstallDirectories -RegistryEntries @($singleEntry, $secondEntry))
  Assert-True ($multipleEntries.Count -eq 2) 'Multiple registry entries were not preserved as a collection.'

  Assert-Throws {
    Select-ApplicationExecutableCandidate -Candidates @() -ExecutableName $executableName
  } 'No existing executable'

  $selected = Select-ApplicationExecutableCandidate -Candidates @((Get-Item -LiteralPath $firstExecutable)) -ExecutableName $executableName
  Assert-True ($selected.FullName -eq $firstExecutable) 'A single executable candidate was not selected.'

  Assert-Throws {
    Select-ApplicationExecutableCandidate `
      -Candidates @((Get-Item -LiteralPath $firstExecutable), (Get-Item -LiteralPath $secondExecutable)) `
      -ExecutableName $executableName
  } 'multiple'

  Assert-Throws {
    Select-ApplicationExecutableCandidate `
      -Candidates @((Get-Item -LiteralPath $firstExecutable)) `
      -ExecutableName 'Different App.exe'
  } 'No existing executable'

  Write-Output 'Windows smoke-test helper tests passed.'
} finally {
  Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction SilentlyContinue
}
