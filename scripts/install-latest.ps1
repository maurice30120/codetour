# The CodeTour Installer for Windows: installs or updates every CodeTour
# component of this machine in one command (ADR 0040).
#
# From a GitHub release of $env:CODETOUR_REPO (default maurice30120/codetour) —
# the assets the Release workflow builds and attaches in CI — it downloads the
# standalone CLI archive and the VS Code extension VSIX for win32-x64, verifies
# both against the release's SHA256SUMS, and then:
#   1. installs the standalone CLI (Node.js bundled) under
#      %LOCALAPPDATA%\codetour, without administrator rights: cli\ holds the
#      release, the VSIX beside it, and bin\codetour.cmd is added to the user
#      Path;
#   2. installs the integration of each chosen Host through that CLI: the
#      `codetour --install` picker in an interactive console,
#      $env:CODETOUR_HOSTS when set, otherwise `codetour --install all`.
#      VS Code receives the extension only when its `code` command is on Path.
# Running it again replaces the installed release. `codetour --uninstall`
# removes everything, this CLI included.
#
# Settings: $env:CODETOUR_TAG (exact release), $env:CODETOUR_CHANNEL = "beta"
# (accept pre-releases), $env:CODETOUR_REPO (fork), $env:CODETOUR_HOSTS
# (comma-separated Host ids, "all" or "none"), $env:CODETOUR_VSIX_URL and
# $env:CODETOUR_CLI_URL (explicit downloads; a file given this way is not in
# SHA256SUMS and is not verified), $env:GITHUB_TOKEN (GitHub API requests only).
# See README.md >> Install or update with one command.

$ErrorActionPreference = "Stop"

if ($PSVersionTable.PSVersion.Major -le 5) {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}

function Get-Release([string]$uri) {
  if ($env:GITHUB_TOKEN) {
    try {
      return Invoke-RestMethod -Uri $uri -Headers @{ Authorization = "Bearer $($env:GITHUB_TOKEN)" }
    } catch {
      # An expired token must not block a public release: retry anonymously.
    }
  }
  return Invoke-RestMethod -Uri $uri
}

function Save-Download([string]$uri, [string]$file) {
  try {
    Invoke-WebRequest -Uri $uri -OutFile $file -UseBasicParsing
  } catch {
    throw "Could not download $uri; nothing was installed. $_"
  }
}

# Fails, before anything is installed, unless SHA256SUMS lists the asset with
# the downloaded file's checksum.
function Assert-Checksum([string]$sums, [string]$file, [string]$name) {
  $expected = $null
  foreach ($line in Get-Content -LiteralPath $sums) {
    $parts = $line.Trim() -split '\s+', 2
    if ($parts.Count -eq 2 -and $parts[1].TrimStart('*') -eq $name) {
      $expected = $parts[0]
      break
    }
  }
  if (-not $expected) {
    throw "SHA256SUMS lists no checksum for $name; nothing was installed."
  }
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash
  if ($actual -ne $expected) {
    throw "Checksum mismatch for $name (expected $expected, got $actual); nothing was installed. Retry the download, or report it if it persists."
  }
}

# The user Path is read and written raw (REG_EXPAND_SZ), so entries such as
# %USERPROFILE%\bin keep expanding; setting a user variable through .NET then
# broadcasts the change to new terminals.
function Add-UserPathEntry([string]$entry) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
  try {
    $current = [string]$key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $entries = @($current -split ";" | Where-Object { $_ })
    if ($entries | Where-Object { $_.TrimEnd("\") -ieq $entry.TrimEnd("\") }) {
      return $false
    }
    $key.SetValue("Path", (@($entries) + $entry) -join ";", [Microsoft.Win32.RegistryValueKind]::ExpandString)
  } finally {
    $key.Close()
  }
  [Environment]::SetEnvironmentVariable("CODETOUR_INSTALLER_REFRESH", "1", "User")
  [Environment]::SetEnvironmentVariable("CODETOUR_INSTALLER_REFRESH", $null, "User")
  return $true
}

try {
  $repo = if ($env:CODETOUR_REPO) { $env:CODETOUR_REPO } else { "maurice30120/codetour" }
  $releasesUrl = "https://github.com/$repo/releases"
  $architecture = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  if ($architecture -ne "AMD64") {
    throw "Unsupported architecture '$architecture': the release ships win32-x64 only. Download the assets manually from $releasesUrl."
  }
  $target = "win32-x64"

  $vsixUrl = $env:CODETOUR_VSIX_URL
  $cliUrl = $env:CODETOUR_CLI_URL
  $sumsUrl = $null
  $tag = "explicit URL override"
  if (-not $vsixUrl -or -not $cliUrl) {
    $apiPath = "/releases/latest"
    if ($env:CODETOUR_TAG) {
      $apiPath = "/releases/tags/$($env:CODETOUR_TAG)"
    } elseif ($env:CODETOUR_CHANNEL -eq "beta") {
      $apiPath = "/releases"
    }
    $release = @(Get-Release "https://api.github.com/repos/$repo$apiPath")[0]
    $tag = $release.tag_name
    $find = { param($pattern) $release.assets | Where-Object { $_.name -like $pattern } | Select-Object -First 1 }
    if (-not $vsixUrl) { $vsixUrl = (& $find "codetour-$target-*.vsix").browser_download_url }
    if (-not $cliUrl) { $cliUrl = (& $find "codetour-cli-$target-*.zip").browser_download_url }
    $sumsUrl = (& $find "SHA256SUMS").browser_download_url
    if (-not $vsixUrl -or -not $cliUrl -or -not $sumsUrl) {
      $hint = "the Release workflow may still be building; retry in a few minutes."
      if ($env:CODETOUR_CHANNEL -eq "beta") { $hint += " Or pin a release with `$env:CODETOUR_TAG." }
      throw "Release $tag lacks the 'codetour-$target-*.vsix', 'codetour-cli-$target-*.zip' or 'SHA256SUMS' asset; $hint"
    }
  }

  $installDir = Join-Path $env:LOCALAPPDATA "codetour"
  $binDir = Join-Path $installDir "bin"
  $cliDir = Join-Path $installDir "cli"
  New-Item -ItemType Directory -Force -Path $installDir | Out-Null
  # The download directory sits inside the installation directory, so the
  # final move of the new release is a rename on the same volume.
  $work = Join-Path $installDir (".download." + [IO.Path]::GetRandomFileName())
  New-Item -ItemType Directory -Path $work | Out-Null
  try {
    $ProgressPreference = "SilentlyContinue"
    $vsixName = ($vsixUrl -split "/")[-1]
    $cliName = ($cliUrl -split "/")[-1]
    $vsix = Join-Path $work $vsixName
    $archive = Join-Path $work $cliName
    Save-Download $vsixUrl $vsix
    Save-Download $cliUrl $archive
    if ($sumsUrl) {
      $sums = Join-Path $work "SHA256SUMS"
      Save-Download $sumsUrl $sums
      if (-not $env:CODETOUR_VSIX_URL) { Assert-Checksum $sums $vsix $vsixName }
      if (-not $env:CODETOUR_CLI_URL) { Assert-Checksum $sums $archive $cliName }
    }

    # The archive holds one top-level directory, codetour-cli-<target>-<version>.
    $extract = Join-Path $work "extract"
    Expand-Archive -LiteralPath $archive -DestinationPath $extract
    $releaseDir = @(Get-ChildItem -LiteralPath $extract -Directory)
    if ($releaseDir.Count -ne 1 -or -not (Test-Path -LiteralPath (Join-Path $releaseDir[0].FullName "codetour.cmd"))) {
      throw "$cliName is not a CodeTour CLI archive; nothing was installed."
    }
    $releaseDir = $releaseDir[0].FullName
    Copy-Item -LiteralPath $vsix -Destination (Join-Path $releaseDir $vsixName)

    Write-Host "Installing the CodeTour CLI (release $tag) into $installDir..."
    $previous = Join-Path $work "previous"
    if (Test-Path -LiteralPath $cliDir) {
      try {
        Move-Item -LiteralPath $cliDir -Destination $previous
      } catch {
        throw "Could not replace $cliDir; close every running codetour command and retry. $_"
      }
    }
    try {
      Move-Item -LiteralPath $releaseDir -Destination $cliDir
    } catch {
      if (Test-Path -LiteralPath $previous) { Move-Item -LiteralPath $previous -Destination $cliDir }
      throw "Could not move the new release into $cliDir; the previous installation was kept. $_"
    }
    New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    [IO.File]::WriteAllText((Join-Path $binDir "codetour.cmd"), "@echo off`r`n`"%LOCALAPPDATA%\codetour\cli\codetour.cmd`" %*`r`n")
    $marker = @{ installer = "codetour"; release = $tag; bin = $binDir } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText((Join-Path $installDir "installation.json"), "$marker`n")
  } finally {
    Remove-Item -Recurse -Force -LiteralPath $work -ErrorAction SilentlyContinue
  }

  if (Add-UserPathEntry $binDir) {
    Write-Host "Path: added $binDir to the user Path."
  } else {
    Write-Host "Path: the user Path already lists $binDir."
  }
  $env:Path = "$binDir;$env:Path"
  # The VSIX installed beside the CLI, not one the current directory holds.
  $env:CODETOUR_VSIX = Join-Path $cliDir $vsixName

  $hasCode = [bool](Get-Command code -ErrorAction SilentlyContinue)
  if (-not $hasCode) {
    Write-Host "VS Code's 'code' command is not on Path: the extension is skipped. Once 'code' is available, run: codetour --install vscode"
  }

  # Each codetour call is its own statement, so the picker writes to and reads
  # from the console directly.
  Write-Host "Installing the integrations of the chosen Hosts..."
  $hostsOk = $true
  $hosts = $env:CODETOUR_HOSTS
  if ($hosts -eq "none") {
    Write-Host "CODETOUR_HOSTS=none: no Host integration was installed."
  } elseif ($hosts -and $hosts -ne "all") {
    foreach ($id in ($hosts -split "," | ForEach-Object { $_.Trim() } | Where-Object { $_ })) {
      & codetour --install $id
      if ($LASTEXITCODE -ne 0) { $hostsOk = $false }
    }
  } elseif (-not $hosts -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected) {
    & codetour --install
    if ($LASTEXITCODE -ne 0) { $hostsOk = $false }
  } else {
    & codetour --install all
    if ($LASTEXITCODE -ne 0) { $hostsOk = $false }
  }
  if (-not $hostsOk) {
    Write-Warning "Some Host integrations could not be installed; run 'codetour --agents' for the state and 'codetour --install <host>' to retry."
  }
  Write-Host "Done. Open a new terminal to use codetour ($binDir\codetour.cmd)."
  if ($hasCode) { Write-Host "Reload the VS Code window to load the installed extension." }
} catch {
  Write-Error "install-latest: $_"
  exit 1
}
