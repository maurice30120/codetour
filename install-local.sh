#!/usr/bin/env bash
# Install the local agent integrations and refresh CodeTour in VS Code.
set -euo pipefail
root="$(cd -- "$(dirname -- "$0")" && pwd -P)"
ct="$root"
usage() {
  cat <<'HELP'
Usage: ./install-local.sh [--pi | --copilot | --vscode] [--help]

Build CodeTour from this checkout and install its local integration into Pi and
GitHub Copilot CLI (both by default).
--pi or --copilot selects the agent integration to install. If VS Code is
detected (Insiders first, then stable), its CodeTour extension is refreshed from
the local build as well.
--vscode (or --insiders) installs only the CodeTour extension in that VS Code.
An existing CodeTour installation may be replaced; other plugins and settings
are preserved.
The CodeTour command line is installed as a real package in the global npm
prefix, so `codetour` stays on PATH for both hosts and keeps working if this
checkout moves; re-running this script replaces it with the revision it builds.
Re-run after source changes. The commands modify user-level host configuration
and may need network access for npm dependencies.
HELP
}
pi=1; copilot=1; vscode_only=0
selector=0
for arg in "$@"; do
  case "$arg" in
    --pi|--copilot|--vscode|--insiders)
      selector=$((selector + 1))
      [ "$selector" -le 1 ] || { usage >&2; exit 2; }
      if [ "$arg" = --pi ]; then copilot=0
      elif [ "$arg" = --copilot ]; then pi=0
      else pi=0; copilot=0; vscode_only=1; fi ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
fail() { printf 'install-local: %s\n' "$*" >&2; exit 1; }
for cmd in node npm; do command -v "$cmd" >/dev/null || fail "$cmd is required on PATH"; done
[ -f "$ct/package.json" ] || fail 'expected the CodeTour checkout at the repository root'

# VS Code Insiders wins when both editions are installed; stable is the fallback.
vscode=""; editor_name=""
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

prepare_codetour_dependencies() {
  local dir
  for dir in "$ct" "$ct/packages/description-renderer" "$ct/packages/tour-generation"; do
    [ ! -f "$dir/package-lock.json" ] || [ -d "$dir/node_modules" ] || npm ci --prefix "$dir"
  done
}

package_codetour() {
  local target
  target="$(node -p 'require(process.argv[1]).hostTarget()' "$ct/scripts/prepare-resvg-runtime.js")"
  vsix="$ct/$(node -p '
    const pkg = require(process.argv[1]);
    `${pkg.name}-${process.argv[2]}-${pkg.version}.vsix`;
  ' "$ct/package.json" "$target")"
  CODETOUR_TARGET="$target" npm --prefix "$ct" run package
  [ -f "$vsix" ] || fail "packaging did not produce $vsix"
}

install_codetour_vscode() {
  printf '\nInstalling CodeTour in %s...\n' "$editor_name"
  "$vscode" --install-extension "$vsix" --force
  printf 'Reload any open %s window to load this build.\n' "$editor_name"
}

if (( vscode_only )); then
  [ -n "$vscode" ] || fail 'VS Code not found; put code-insiders or code on PATH'
  prepare_codetour_dependencies
  package_codetour
  install_codetour_vscode
  exit 0
fi

if (( pi )); then command -v pi >/dev/null || fail 'pi is required on PATH (or use --copilot)'; fi
if (( copilot )); then command -v copilot >/dev/null || fail 'copilot is required on PATH (or use --pi)'; fi

printf 'Building CodeTour from %s\n' "$ct"
prepare_codetour_dependencies
# Embedded integrations must be regenerated before building the CLI.
npm --prefix "$ct" run embed:copilot-plugin
npm --prefix "$ct" run embed:pi-plugin
if [ -n "$vscode" ]; then
  package_codetour
else
  npm --prefix "$ct" run build
fi
cli="$ct/dist/cli.js"
[ -f "$cli" ] || fail "build did not produce $cli"
# The bundle is written without the executable bit: the global `codetour` entry
# is a symlink to it, and the command would answer "Permission denied".
chmod +x "$cli"

# Both hosts need `codetour` on PATH by name (the Copilot skill and the Pi
# launcher.json invoke the command, not a checkout path), so the CLI goes into
# the global npm prefix as a real package rather than a symlink into the
# checkout: a link dies with the checkout, as happened before. Each run of this
# script replaces that package with the revision just built.
#
# The staged package.json declares the only two runtime externals of the CLI
# bundle (webpack.config.js: `@b9g/termdom` and `punycode/`; the rasterizer
# travels inside dist/resvg-runtime). The `--help` probe below is what proves
# the closure is complete before the hosts are installed.
printf 'Installing the CodeTour CLI in the global npm prefix\n'
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/package"
cp -R "$ct/dist" "$stage/package/dist"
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
      "@b9g/termdom": src.dependencies["@b9g/termdom"],
      "punycode": punycode.version
    }
  };
  fs.writeFileSync(process.argv[3], JSON.stringify(staged, null, 2) + "\n");
' "$ct/package.json" "$ct" "$stage/package/package.json" \
  || fail 'could not prepare the global CodeTour package'
npm install -g --install-links --no-audit --no-fund "$stage/package" >/dev/null \
  || fail 'could not install codetour globally; check that the global npm prefix is writable'
bin="$(command -v codetour || true)"
[ -n "$bin" ] || fail 'codetour is not on PATH after the global install; check the global npm bin directory'
"$bin" --help >/dev/null || fail "the installed command $bin does not start: its runtime dependencies are incomplete"
printf 'CodeTour CLI: %s\n' "$bin"
if (( pi )); then
  printf '\nInstalling CodeTour in Pi...\n'
  "$bin" --install pi
fi
if (( copilot )); then
  printf '\nInstalling CodeTour in Copilot CLI...\n'
  "$bin" --install copilot
fi
if [ -n "$vscode" ]; then install_codetour_vscode; fi
printf '\nInstallation complete. Start new sessions in a trusted project.\n'
(( pi == 0 )) || printf 'Pi: /codetour-read and /codetour-write.\n'
(( copilot == 0 )) || printf 'Copilot: /codetour-read and /codetour-write.\n'
printf 'The global codetour command is a copy of this checkout: this script replaces it on every run.\n'
printf 'Rerun this script after changes.\n'
