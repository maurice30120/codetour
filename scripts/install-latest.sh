#!/bin/sh
# The CodeTour Installer for macOS and Linux: installs or updates every CodeTour
# component of this machine in one command (ADR 0040).
#
# From a GitHub release of ${CODETOUR_REPO:-maurice30120/codetour} — the assets
# the Release workflow builds and attaches in CI — it downloads the standalone
# CLI archive and the VS Code extension VSIX of this platform, verifies both
# against the release's SHA256SUMS, and then:
#   1. installs the standalone CLI (Node.js bundled) under ~/.codetour, without
#      administrator rights: ~/.codetour/cli holds the release, the VSIX beside
#      it, and ~/.codetour/bin/codetour is the command put on PATH through one
#      marked line in the shell profile;
#   2. installs the integration of each chosen Host through that CLI: the
#      `codetour --install` picker on the terminal, CODETOUR_HOSTS when set,
#      otherwise `codetour --install all`. VS Code receives the extension only
#      when its `code` command is on PATH.
# Running it again replaces the installed release. `codetour --uninstall`
# removes everything, this CLI included. See README.md >> Install, in the one-
# command block. On Windows, use install-latest.ps1 from PowerShell.
#
# Settings, relative to the default (latest stable release, Host picker):
#   CODETOUR_TAG=<tag>            install this exact release
#   CODETOUR_CHANNEL=beta         accept the newest release even when it is
#                                 marked as a pre-release
#   CODETOUR_REPO=<owner>/<repo>  serve a fork
#   CODETOUR_HOSTS=<ids>|all|none answer the Host picker in advance, for
#                                 example CODETOUR_HOSTS=copilot,pi
#   CODETOUR_VSIX_URL=<url>       install this VSIX instead of the release's
#   CODETOUR_CLI_URL=<url>        install this CLI archive instead of the
#                                 release's; an explicit URL is not listed in
#                                 SHA256SUMS, so that file is not verified
#   GITHUB_TOKEN=<token>          authenticate the GitHub API requests only

set -eu

PATH_MARK='# Added by the CodeTour Installer'

fail() {
  printf 'install-latest: %s\n' "$1" >&2
  exit 1
}

warn() {
  printf 'install-latest: %s\n' "$1" >&2
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    return 1
  fi
}

# verify_checksum <SHA256SUMS> <downloaded file> <asset name>
# Fails, before anything is installed, unless SHA256SUMS lists the asset with
# the downloaded file's checksum.
verify_checksum() {
  expected="$(awk -v name="$3" '$2 == name || $2 == "*" name { print tolower($1); exit }' "$1")"
  [ -n "$expected" ] || fail "SHA256SUMS lists no checksum for $3; nothing was installed."
  actual="$(sha256_of "$2")" || fail "Neither sha256sum nor shasum is available to verify $3; nothing was installed."
  [ "$actual" = "$expected" ] || fail "Checksum mismatch for $3 (expected $expected, got $actual); nothing was installed. Retry the download, or report it if it persists."
}

# The shell profiles that receive the PATH line, for the user's login shell.
shell_profiles() {
  case "$(basename "${1:-sh}")" in
    zsh) printf '%s\n' "$HOME/.zshrc" ;;
    bash)
      printf '%s\n' "$HOME/.bashrc"
      if [ -f "$HOME/.bash_profile" ]; then
        printf '%s\n' "$HOME/.bash_profile"
      else
        printf '%s\n' "$HOME/.profile"
      fi
      ;;
    *) printf '%s\n' "$HOME/.profile" ;;
  esac
}

# One line, guarded so that a profile sourcing another never repeats the entry.
path_line() {
  # shellcheck disable=SC2016 # $PATH is expanded by the shell reading the profile.
  printf 'case ":$PATH:" in *":%s:"*) ;; *) export PATH="%s:$PATH" ;; esac %s\n' "$1" "$1" "$PATH_MARK"
}

# add_path_line <profile> <bin directory>: idempotent; an older marked line
# (another directory) is replaced in place, which keeps a symlinked profile.
add_path_line() {
  line="$(path_line "$2")"
  if [ -f "$1" ] && grep -Fqx -- "$line" "$1"; then
    return 0
  fi
  if [ -f "$1" ] && grep -Fq -- "$PATH_MARK" "$1"; then
    kept="$(grep -Fv -- "$PATH_MARK" "$1" || true)"
    printf '%s\n%s\n' "$kept" "$line" >"$1"
    return 0
  fi
  if [ -s "$1" ] && [ -n "$(tail -c 1 "$1")" ]; then
    printf '\n' >>"$1"
  fi
  printf '%s\n' "$line" >>"$1"
}

api_get() {
  if [ -n "${GITHUB_TOKEN:-}" ] &&
    curl -fsSL --retry 3 -H "Authorization: Bearer $GITHUB_TOKEN" "$1" 2>/dev/null; then
    return 0
  fi
  curl -fsSL --retry 3 "$1"
}

# release_asset <release JSON> <tag> <asset name pattern>
release_asset() {
  printf '%s\n' "$1" | grep -o "https://[^\"]*/download/[^\"]*/$3" | grep -F "/download/$2/" | head -n 1 || true
}

download() {
  curl -fSL --retry 3 -o "$2" "$1" || fail "Could not download $1; nothing was installed."
}

# A terminal the CLI picker can ask on: under `curl | sh` standard input is the
# script, so the picker reads /dev/tty, which must really open.
has_terminal() {
  [ -t 1 ] && (: </dev/tty) 2>/dev/null
}

install_hosts() {
  hosts="${CODETOUR_HOSTS:-}"
  if [ -n "$hosts" ]; then
    case "$hosts" in
      none) printf 'CODETOUR_HOSTS=none: no Host integration was installed.\n'; return 0 ;;
      all) codetour --install all; return ;;
    esac
    status=0
    for id in $(printf '%s\n' "$hosts" | tr ',' ' '); do
      codetour --install "$id" || status=1
    done
    return "$status"
  fi
  if has_terminal; then
    codetour --install </dev/tty
  else
    codetour --install all
  fi
}

main() {
  repo="${CODETOUR_REPO:-maurice30120/codetour}"
  releases_url="https://github.com/$repo/releases"
  api_base="https://api.github.com/repos/$repo"

  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    MINGW* | MSYS* | CYGWIN*)
      fail "On Windows, run the Installer from PowerShell: irm https://raw.githubusercontent.com/$repo/main/scripts/install-latest.ps1 | iex"
      ;;
    *) fail "Unsupported operating system '$(uname -s)'. Download the assets manually from $releases_url." ;;
  esac
  machine="$(uname -m)"
  case "$machine" in
    arm64 | aarch64) arch=arm64 ;;
    x86_64 | amd64) arch=x64 ;;
    *) fail "Unsupported architecture '$machine'. Download the assets manually from $releases_url." ;;
  esac
  target="$os-$arch"

  vsix_url="${CODETOUR_VSIX_URL:-}"
  cli_url="${CODETOUR_CLI_URL:-}"
  sums_url=""
  tag="explicit URL override"
  if [ -z "$vsix_url" ] || [ -z "$cli_url" ]; then
    channel="${CODETOUR_CHANNEL:-stable}"
    api_path="/releases/latest"
    if [ -n "${CODETOUR_TAG:-}" ]; then
      api_path="/releases/tags/$CODETOUR_TAG"
    elif [ "$channel" = "beta" ]; then
      api_path="/releases"
    fi
    release_json="$(api_get "$api_base$api_path")" || fail "Could not fetch $api_base$api_path. Check the network, the GitHub API rate limit, or that the release exists ($releases_url). A repository holding only pre-releases makes the default stable channel fail with 404 — retry with CODETOUR_TAG=<tag>."
    tag="$(printf '%s\n' "$release_json" | grep -o '"tag_name": *"[^"]*"' | sed 's/"tag_name": *"\([^"]*\)".*/\1/' | head -n 1)"
    [ -n "$vsix_url" ] || vsix_url="$(release_asset "$release_json" "$tag" "codetour-$target-[0-9][0-9.]*\.vsix")"
    [ -n "$cli_url" ] || cli_url="$(release_asset "$release_json" "$tag" "codetour-cli-$target-[0-9][0-9.]*\.tar\.gz")"
    sums_url="$(release_asset "$release_json" "$tag" "SHA256SUMS")"
    if [ -z "$vsix_url" ] || [ -z "$cli_url" ] || [ -z "$sums_url" ]; then
      hint="the Release workflow may still be building; retry in a few minutes."
      [ "$channel" != "beta" ] || hint="$hint Or pin a release with CODETOUR_TAG=<tag>."
      fail "Release $tag lacks the 'codetour-$target-*.vsix', 'codetour-cli-$target-*.tar.gz' or 'SHA256SUMS' asset; $hint"
    fi
  fi

  install_dir="$HOME/.codetour"
  bin_dir="$install_dir/bin"
  mkdir -p "$install_dir" || fail "Could not create $install_dir."
  # The download directory sits inside the installation directory, so the
  # final move of the new release is a rename on the same file system.
  work_dir="$(mktemp -d "$install_dir/.download.XXXXXX")" || fail "Could not create a download directory in $install_dir."
  trap 'trap - EXIT INT TERM; rm -rf "$work_dir"' EXIT INT TERM

  vsix_name="$(printf '%s\n' "$vsix_url" | sed 's|.*/||')"
  cli_name="$(printf '%s\n' "$cli_url" | sed 's|.*/||')"
  download "$vsix_url" "$work_dir/$vsix_name"
  download "$cli_url" "$work_dir/$cli_name"
  if [ -n "$sums_url" ]; then
    download "$sums_url" "$work_dir/SHA256SUMS"
    [ -n "${CODETOUR_VSIX_URL:-}" ] || verify_checksum "$work_dir/SHA256SUMS" "$work_dir/$vsix_name" "$vsix_name"
    [ -n "${CODETOUR_CLI_URL:-}" ] || verify_checksum "$work_dir/SHA256SUMS" "$work_dir/$cli_name" "$cli_name"
  fi

  # The archive holds one top-level directory, codetour-cli-<target>-<version>.
  mkdir "$work_dir/extract"
  tar -xzf "$work_dir/$cli_name" -C "$work_dir/extract" || fail "Could not extract $cli_name; nothing was installed."
  set -- "$work_dir/extract"/*
  [ "$#" -eq 1 ] && [ -x "$1/codetour" ] || fail "$cli_name is not a CodeTour CLI archive; nothing was installed."
  release_dir="$1"
  cp "$work_dir/$vsix_name" "$release_dir/$vsix_name"

  printf 'Installing the CodeTour CLI (release %s) into %s...\n' "$tag" "$install_dir"
  if [ -d "$install_dir/cli" ]; then
    mv "$install_dir/cli" "$work_dir/previous"
  fi
  if ! mv "$release_dir" "$install_dir/cli"; then
    [ ! -d "$work_dir/previous" ] || mv "$work_dir/previous" "$install_dir/cli"
    fail "Could not move the new release into $install_dir/cli; the previous installation was kept."
  fi
  mkdir -p "$bin_dir"
  printf '#!/bin/sh\nexec "%s/cli/codetour" "$@"\n' "$install_dir" >"$work_dir/codetour"
  chmod 755 "$work_dir/codetour"
  mv "$work_dir/codetour" "$bin_dir/codetour"
  printf '{ "installer": "codetour", "release": "%s", "bin": "%s" }\n' "$tag" "$bin_dir" >"$install_dir/installation.json"

  shell_profiles "${SHELL:-sh}" | while IFS= read -r profile; do
    add_path_line "$profile" "$bin_dir" || fail "Could not add $bin_dir to PATH in $profile."
    printf 'PATH: %s lists %s.\n' "$profile" "$bin_dir"
  done
  PATH="$bin_dir:$PATH"
  export PATH
  # The VSIX installed beside the CLI, not one the current directory holds.
  CODETOUR_VSIX="$install_dir/cli/$vsix_name"
  export CODETOUR_VSIX

  if command -v code >/dev/null 2>&1; then
    has_code=1
  else
    has_code=0
    printf "VS Code's 'code' command is not on PATH: the extension is skipped. Once 'code' is available, run: codetour --install vscode\n"
  fi

  printf 'Installing the integrations of the chosen Hosts...\n'
  install_hosts || warn "some Host integrations could not be installed; run 'codetour --agents' for the state and 'codetour --install <host>' to retry."

  printf 'Done. Open a new terminal to use codetour (%s).\n' "$bin_dir/codetour"
  [ "$has_code" -eq 0 ] || printf 'Reload the VS Code window to load the installed extension.\n'
}

# A test sources the functions above without running the Installer.
[ "${CODETOUR_INSTALLER_SOURCE_ONLY:-}" = 1 ] || main "$@"
