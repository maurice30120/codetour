#!/usr/bin/env bash
# Build this checkout and install it on this machine: the VS Code extension,
# the `codetour` command on PATH, the Pi and GitHub Copilot CLI integrations,
# and, on request, the standalone CLI archive.
#
# Every run replaces what the previous run installed with the revision it just
# built, so re-run it after source changes. It only writes into this checkout's
# build output, the global npm prefix, the two agent hosts and VS Code; it never
# touches Git state and never needs administrator rights.
set -euo pipefail
root="$(cd -- "$(dirname -- "$0")/.." && pwd -P)"
ct="$root"

usage() {
  cat <<'HELP'
Usage: scripts/install-local.sh [options]

Build CodeTour from this checkout and install what it produces on this machine.
With no selector, the Pi and GitHub Copilot CLI integrations are installed, and
the VS Code extension is refreshed when VS Code is detected (Insiders first,
then stable).

Targets:
  --pi                  install only the Pi integration
  --copilot             install only the GitHub Copilot CLI integration
  --vscode, --insiders  install only the VS Code extension

Options:
  --standalone[=DIR]    also build the standalone archive (default:
                        $TMPDIR/codetour-standalone), the standalone CLI
                        usable without the global install
  --verify              run the fast type check and the standalone test suite
                        against the build before installing anything
  --dry-run             print every step without running it; nothing is built,
                        installed or written
  -h, --help            show this help

Settings:
  CODETOUR_VSCODE=<path>  use this VS Code CLI instead of detecting one
  CODETOUR_SKIP_VSCODE=1  install no VS Code extension on this run

An existing CodeTour installation may be replaced; other plugins and settings
are preserved. The `codetour` command is installed as a real package in the
global npm prefix, so it stays on PATH for both hosts and keeps working if this
checkout moves. The commands modify user-level host configuration and may need
network access for npm dependencies.
HELP
}
pi=1; copilot=1; vscode_only=0
standalone=0; standalone_dir="${TMPDIR:-/tmp}/codetour-standalone"
verify=0; dry=0
selector=0
for arg in "$@"; do
  case "$arg" in
    --pi|--copilot|--vscode|--insiders)
      selector=$((selector + 1))
      [ "$selector" -le 1 ] || { usage >&2; exit 2; }
      if [ "$arg" = --pi ]; then copilot=0
      elif [ "$arg" = --copilot ]; then pi=0
      else pi=0; copilot=0; vscode_only=1; fi ;;
    --standalone) standalone=1 ;;
    --standalone=*) standalone=1; standalone_dir="${arg#*=}" ;;
    --verify) verify=1 ;;
    --dry-run) dry=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
fail() { printf 'install-local: %s\n' "$*" >&2; exit 1; }
note() { printf 'install-local: %s\n' "$*"; }
run() {
  if (( dry )); then
    printf 'would run: %s\n' "$*"
  else
    "$@"
  fi
}
need() {
  command -v "$1" >/dev/null 2>&1 && return 0
  if (( dry )); then note "$1 is not on PATH; the real run would stop here"; return 0; fi
  fail "$2"
}
for cmd in node npm; do need "$cmd" "$cmd is required on PATH"; done
[ -f "$ct/package.json" ] || fail 'expected the CodeTour checkout at the repository root'

# VS Code Insiders wins when both editions are installed; stable is the fallback.
vscode=""; editor_name=""
if [ -n "${CODETOUR_SKIP_VSCODE:-}" ]; then
  :
elif [ -n "${CODETOUR_VSCODE:-}" ]; then
  vscode="$CODETOUR_VSCODE"; editor_name="VS Code"
else
  for edition in "code-insiders:Visual Studio Code - Insiders:VS Code Insiders" "code:Visual Studio Code:VS Code"; do
    IFS=: read -r cmd app label <<<"$edition"
    candidate="$(type -P "$cmd" || true)"
    if [ -z "$candidate" ] && [ "$(uname -s)" = Darwin ]; then
      for app_dir in /Applications "$HOME/Applications"; do
        if [ -x "$app_dir/$app.app/Contents/Resources/app/bin/$cmd" ]; then
          candidate="$app_dir/$app.app/Contents/Resources/app/bin/$cmd"; break
        fi
      done
    fi
    if [ -n "$candidate" ]; then vscode="$candidate"; editor_name="$label"; break; fi
  done
fi

# The `codetour` binary this run installs. The hosts are installed through that
# path rather than through PATH, which may still resolve an older revision.
codetour_bin=""
# The staging directory of the global install; the EXIT trap removes it.
stage_dir=""

prepare_codetour_dependencies() {
  local dir
  for dir in "$ct" "$ct/packages/description-renderer" "$ct/packages/tour-generation"; do
    [ ! -f "$dir/package-lock.json" ] || [ -d "$dir/node_modules" ] || run npm ci --prefix "$dir"
  done
}

# The generated modules travel inside the bundle: a local build must regenerate
# them from the sources it just checked out, or the installed reader serves the
# previous revision's plugins and review skill. The removed web reader has no
# embed step left; its script was deleted with the renderer (PR #458, #459).
regenerate_embedded_sources() {
  local script
  for script in embed:copilot-plugin embed:pi-plugin embed:review-skill; do
    run npm --prefix "$ct" run "$script"
  done
}

package_codetour() {
  local target
  target="$(node -p 'require(process.argv[1]).hostTarget()' "$ct/scripts/prepare-resvg-runtime.js")"
  vsix="$ct/$(node -p '
    const pkg = require(process.argv[1]);
    `${pkg.name}-${process.argv[2]}-${pkg.version}.vsix`;
  ' "$ct/package.json" "$target")"
  run env CODETOUR_TARGET="$target" npm --prefix "$ct" run package
  (( dry )) || [ -f "$vsix" ] || fail "packaging did not produce $vsix"
}

install_codetour_vscode() {
  printf '\nInstalling CodeTour in %s...\n' "$editor_name"
  run "$vscode" --install-extension "$vsix" --force
  printf 'Reload any open %s window to load this build.\n' "$editor_name"
}

install_codetour_cli() {
  # Both hosts need `codetour` on PATH by name (the Copilot skill and the Pi
  # launcher.json invoke the command, not a checkout path), so the CLI goes into
  # the global npm prefix as a real package rather than a symlink into the
  # checkout: a link dies with the checkout, as happened before. Each run
  # replaces that package with the revision it just built.
  #
  # The staged package.json declares the only two runtime externals of the CLI
  # bundle (webpack.config.js: `@b9g/termdom` and `punycode/`; the rasterizer
  # travels inside dist/resvg-runtime). The `--help` probe proves the closure is
  # complete before the hosts are installed.
  local bin
  if (( dry )); then
    printf 'would install the CodeTour CLI in the global npm prefix from %s\n' "$ct/dist"
    codetour_bin="codetour"
    return 0
  fi
  # The staging directory outlives this function only long enough for the EXIT
  # trap to remove it, so it is a global: a `local` is already unbound when the
  # trap runs under `set -u`, and the script would fail after a full install.
  stage_dir="$(mktemp -d)"
  trap '[ -z "${stage_dir:-}" ] || rm -rf "$stage_dir"' EXIT
  mkdir -p "$stage_dir/package"
  cp -R "$ct/dist" "$stage_dir/package/dist"
  node -e '
    const fs = require("fs"), path = require("path");
    const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
    const src = read(process.argv[1]);
    const punycode = read(path.join(process.argv[2], "node_modules", "punycode", "package.json"));
    const staged = {
      name: src.name,
      version: src.version,
      description: src.description,
      license: src.license,
      bin: src.bin,
      dependencies: {
        "punycode": punycode.version,
        "@b9g/termdom": src.dependencies["@b9g/termdom"]
      }
    };
    fs.writeFileSync(process.argv[3], JSON.stringify(staged, null, 2) + "\n");
  ' "$ct/package.json" "$ct" "$stage_dir/package/package.json" \
    || fail 'could not prepare the global CodeTour package'
  npm install -g --install-links --no-audit --no-fund "$stage_dir/package" >/dev/null \
    || fail 'could not install codetour globally; check that the global npm prefix is writable'
  rm -rf "$stage_dir"
  stage_dir=""
  # The binary this run installed, not whatever `codetour` happens to resolve
  # to: an earlier installation from another Node version can sit ahead of the
  # global prefix on PATH, and the hosts must receive the revision just built.
  bin="$(npm prefix -g)/bin/codetour"
  [ -x "$bin" ] || fail "the global install did not produce $bin; check the global npm bin directory"
  "$bin" --help >/dev/null || fail "the installed command $bin does not start: its runtime dependencies are incomplete"
  codetour_bin="$bin"
  printf 'CodeTour CLI: %s\n' "$bin"
  local on_path
  on_path="$(command -v codetour || true)"
  if [ -n "$on_path" ] && [ "$on_path" != "$bin" ]; then
    note "your PATH resolves codetour to $on_path, not to this build; the hosts are installed through $bin"
  fi
}

if (( vscode_only )); then
  [ -n "$vscode" ] || fail 'VS Code not found; put code-insiders or code on PATH, or set CODETOUR_VSCODE'
  prepare_codetour_dependencies
  package_codetour
  if (( verify )); then
    printf '\nVerifying the build...\n'
    run npm --prefix "$ct" run check:fast
    run npm --prefix "$ct" run test:standalone
  fi
  if (( standalone )); then
    printf '\nBuilding the standalone archive in %s...\n' "$standalone_dir"
    run npm --prefix "$ct" run package:standalone -- --output "$standalone_dir"
  fi
  install_codetour_vscode
  exit 0
fi

if (( pi )); then need pi 'pi is required on PATH (or use --copilot)'; fi
if (( copilot )); then need copilot 'copilot is required on PATH (or use --pi)'; fi

printf 'Building CodeTour from %s\n' "$ct"
prepare_codetour_dependencies
regenerate_embedded_sources
if [ -n "$vscode" ]; then
  package_codetour
else
  run npm --prefix "$ct" run build
fi
cli="$ct/dist/cli.js"
(( dry )) || [ -f "$cli" ] || fail "build did not produce $cli"
if (( dry )); then
  :
else
  # The bundle is written without the executable bit: the global `codetour`
  # entry is a symlink to it, and the command would answer "Permission denied".
  chmod +x "$cli"
fi

if (( verify )); then
  printf '\nVerifying the build...\n'
  run npm --prefix "$ct" run check:fast
  run npm --prefix "$ct" run test:standalone
fi

if (( standalone )); then
  printf '\nBuilding the standalone archive in %s...\n' "$standalone_dir"
  run npm --prefix "$ct" run package:standalone -- --output "$standalone_dir"
fi

printf '\n'
install_codetour_cli
if (( pi )); then
  printf '\nInstalling CodeTour in Pi...\n'
  run "$codetour_bin" --install pi
fi
if (( copilot )); then
  printf '\nInstalling CodeTour in Copilot CLI...\n'
  run "$codetour_bin" --install copilot
fi
if [ -n "$vscode" ]; then install_codetour_vscode; fi

printf '\nInstallation complete. Start new sessions in a trusted project.\n'
(( pi == 0 )) || printf 'Pi: /codetour-read and /codetour-write.\n'
(( copilot == 0 )) || printf 'Copilot: /codetour-read and /codetour-write.\n'
if (( standalone )); then
  printf 'Standalone archive: %s (run its codetour launcher; terminal is the default renderer).\n' "$standalone_dir"
fi
if (( vscode_only == 0 )); then
  printf 'The global codetour command is a copy of this checkout: this script replaces it on every run.\n'
fi
printf 'Rerun this script after changes.\n'
