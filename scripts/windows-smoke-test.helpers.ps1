function Get-OptionalPropertyValue {
  param(
    [AllowNull()][object]$Object,
    [Parameter(Mandatory = $true)][string]$Name
  )

  if (-not $Object) { return $null }
  $property = $Object.PSObject.Properties[$Name]
  if ($property) { return $property.Value }
  return $null
}

function Get-DisplayIconPath {
  param([AllowNull()][string]$DisplayIcon)

  if ([string]::IsNullOrWhiteSpace($DisplayIcon)) { return $null }
  if ($DisplayIcon -match '^\s*"(?<path>[^"]+)"(?:,\s*-?\d+)?\s*$') {
    return $Matches.path
  }
  return ($DisplayIcon -replace ',\s*-?\d+$', '').Trim('"')
}

function Get-UninstallCommandParts {
  param([AllowNull()][string]$UninstallCommand)

  if ([string]::IsNullOrWhiteSpace($UninstallCommand)) { return $null }
  if ($UninstallCommand -match '^\s*"(?<path>[^"]+\.exe)"(?<arguments>.*)$') {
    return [pscustomobject]@{
      Path = $Matches.path
      Arguments = $Matches.arguments.Trim()
    }
  }
  if ($UninstallCommand -match '^\s*(?<path>.+?\.exe)(?<arguments>(?:\s+.*)?)$') {
    return [pscustomobject]@{
      Path = $Matches.path.Trim('"')
      Arguments = $Matches.arguments.Trim()
    }
  }
  return $null
}

function Get-RegisteredInstallDirectories {
  param([AllowEmptyCollection()][object[]]$RegistryEntries = @())

  $directories = @(
    foreach ($entry in $RegistryEntries) {
      if (-not $entry) { continue }
      $installLocation = Get-OptionalPropertyValue -Object $entry -Name 'InstallLocation'
      if (-not [string]::IsNullOrWhiteSpace([string]$installLocation)) {
        $installLocation
      }

      $displayIcon = Get-OptionalPropertyValue -Object $entry -Name 'DisplayIcon'
      $iconPath = Get-DisplayIconPath -DisplayIcon $displayIcon
      if ($iconPath -and [IO.Path]::IsPathRooted($iconPath)) {
        Split-Path -Parent $iconPath
      }

      $uninstallCommand = Get-OptionalPropertyValue -Object $entry -Name 'UninstallString'
      $quietUninstallCommand = Get-OptionalPropertyValue -Object $entry -Name 'QuietUninstallString'
      foreach ($command in @($uninstallCommand, $quietUninstallCommand)) {
        $uninstallParts = Get-UninstallCommandParts -UninstallCommand $command
        if ($uninstallParts -and [IO.Path]::IsPathRooted($uninstallParts.Path)) {
          Split-Path -Parent $uninstallParts.Path
        }
      }
    }
  )

  $uniqueDirectories = @(
    $directories |
      Where-Object { -not [string]::IsNullOrWhiteSpace($_) } |
      ForEach-Object { [IO.Path]::GetFullPath($_) } |
      Sort-Object -Unique
  )
  return $uniqueDirectories
}

function Select-ApplicationExecutableCandidate {
  param(
    [AllowEmptyCollection()][object[]]$Candidates = @(),
    [Parameter(Mandatory = $true)][string]$ExecutableName
  )

  $validCandidates = @(
    $Candidates |
      Where-Object {
        $_ -and
        $_.Name -ieq $ExecutableName -and
        (Test-Path -LiteralPath $_.FullName -PathType Leaf)
      } |
      Sort-Object FullName -Unique
  )

  if ($validCandidates.Count -eq 0) {
    throw "No existing executable named '$ExecutableName' was found."
  }
  if ($validCandidates.Count -gt 1) {
    $paths = $validCandidates | Select-Object -ExpandProperty FullName
    throw "Found multiple '$ExecutableName' candidates; refusing an ambiguous launch:`n$($paths -join "`n")"
  }

  return $validCandidates[0]
}
