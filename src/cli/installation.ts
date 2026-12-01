import { spawn, spawnSync } from "child_process";
import { existsSync, promises as fs, rmSync } from "fs";
import * as os from "os";
import * as path from "path";

// The per-user installation the Installer (scripts/install-latest.sh and
// scripts/install-latest.ps1) creates, ADR 0040:
//
//   <dir>/cli/                the extracted standalone CLI and the VSIX
//   <dir>/bin/codetour[.cmd]  the command the Installer puts on PATH
//   <dir>/installation.json   the marker that makes <dir> Installer-managed
//
// <dir> is ~/.codetour on macOS and Linux, %LOCALAPPDATA%\codetour on Windows.
// `codetour --uninstall` removes it only when the running CLI is that copy: a
// development build or an npm-installed CLI has no marker beside it.

export const INSTALLER_MARKER = "installation.json";

/** The comment that ends the PATH line the Installer appends to a shell profile. */
export const PATH_LINE_MARK = "# Added by the CodeTour Installer";

const SHELL_PROFILES = [".zshrc", ".bashrc", ".bash_profile", ".profile"];

/**
 * The Installer directory holding this CLI, or `undefined` when the CLI is not
 * Installer-managed. `entry` is the running script, `<dir>/cli/dist/cli.js`.
 */
export function installerManagedDirectory(entry: string | undefined): string | undefined {
  if (!entry) return undefined;
  const script = path.resolve(entry);
  const dist = path.dirname(script);
  const cli = path.dirname(dist);
  if (path.basename(script) !== "cli.js" || path.basename(dist) !== "dist" || path.basename(cli) !== "cli") {
    return undefined;
  }
  const directory = path.dirname(cli);
  return existsSync(path.join(directory, INSTALLER_MARKER)) ? directory : undefined;
}

/** A shell profile without the PATH lines the Installer added; idempotent. */
export function removeInstallerPathLines(profile: string): string {
  return profile.split("\n").filter(line => !line.includes(PATH_LINE_MARK)).join("\n");
}

/** A Windows `Path` value without `entry` (case and trailing separator ignored). */
export function removeWindowsPathEntry(value: string, entry: string): string {
  const normalize = (item: string) => item.trim().replace(/[\\/]+$/, "").toLowerCase();
  const target = normalize(entry);
  return value.split(";").filter(item => normalize(item) !== target).join(";");
}

async function readMarker(directory: string): Promise<{ bin?: string }> {
  try {
    return JSON.parse(await fs.readFile(path.join(directory, INSTALLER_MARKER), "utf8"));
  } catch {
    return {};
  }
}

async function removeProfileLines(): Promise<string[]> {
  const edited: string[] = [];
  for (const name of SHELL_PROFILES) {
    const file = path.join(os.homedir(), name);
    let content: string;
    try {
      content = await fs.readFile(file, "utf8");
    } catch {
      continue;
    }
    if (!content.includes(PATH_LINE_MARK)) continue;
    // Writing in place keeps a symlinked profile (a dotfiles checkout) a symlink.
    await fs.writeFile(file, removeInstallerPathLines(content));
    edited.push(file);
  }
  return edited;
}

function powershell(script: string, env: NodeJS.ProcessEnv = {}) {
  return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", windowsHide: true, env: { ...process.env, ...env }
  });
}

// The user Path is read and written raw (REG_EXPAND_SZ), as the Installer does,
// so entries such as %USERPROFILE%\bin keep expanding; setting a user variable
// through .NET then broadcasts the change to new terminals.
function removeWindowsUserPathEntry(bin: string): boolean {
  const read = powershell(
    "(Get-Item 'HKCU:\\Environment').GetValue('Path', '', 'DoNotExpandEnvironmentNames')"
  );
  if (read.status !== 0) return false;
  const current = read.stdout.replace(/\r?\n$/, "");
  const updated = removeWindowsPathEntry(current, bin);
  if (updated === current) return false;
  const write = powershell(
    "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true); " +
    "$key.SetValue('Path', $env:CODETOUR_USER_PATH, 'ExpandString'); $key.Close(); " +
    "[Environment]::SetEnvironmentVariable('CODETOUR_INSTALLER_REFRESH', '1', 'User'); " +
    "[Environment]::SetEnvironmentVariable('CODETOUR_INSTALLER_REFRESH', $null, 'User')",
    { CODETOUR_USER_PATH: updated }
  );
  return write.status === 0;
}

// A running node.exe cannot delete itself: a detached cmd.exe waits for this
// process to exit, then removes the directory.
function scheduleWindowsRemoval(directory: string): void {
  spawn("cmd.exe", ["/d", "/s", "/c", `"ping -n 4 127.0.0.1 >nul & rmdir /s /q "${directory}""`], {
    cwd: os.tmpdir(), detached: true, stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true
  }).unref();
}

/** Remove the Installer-managed CLI at `directory` and the PATH entry the Installer added. */
export async function removeInstallerInstallation(directory: string): Promise<void> {
  if (process.platform === "win32") {
    const bin = (await readMarker(directory)).bin || path.join(directory, "bin");
    if (removeWindowsUserPathEntry(bin)) console.log(`Removed ${bin} from the user Path.`);
    scheduleWindowsRemoval(directory);
    console.log(`The CodeTour CLI at ${directory} is removed once this command exits.`);
  } else {
    for (const file of await removeProfileLines()) console.log(`Removed the CodeTour PATH line from ${file}.`);
    rmSync(directory, { recursive: true, force: true });
    console.log(`Removed the CodeTour CLI from ${directory}.`);
  }
  console.log("Open a new terminal so that PATH no longer lists it.");
}
