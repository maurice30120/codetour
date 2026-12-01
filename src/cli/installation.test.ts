import { test } from "node:test";
import * as assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "os";
import * as path from "path";
import {
  INSTALLER_MARKER, PATH_LINE_MARK, installerManagedDirectory, removeInstallerPathLines, removeWindowsPathEntry
} from "./installation";

// `codetour --uninstall` removes the CLI only when the Installer put it there
// (ADR 0040); these tests pin that boundary and the PATH clean-up.

test("only a CLI under <dir>/cli/dist beside the Installer marker is Installer-managed", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour installer-"));
  try {
    const entry = path.join(root, "cli", "dist", "cli.js");
    mkdirSync(path.dirname(entry), { recursive: true });
    writeFileSync(entry, "");
    assert.equal(installerManagedDirectory(entry), undefined, "no marker: a copy the Installer did not make");
    writeFileSync(path.join(root, INSTALLER_MARKER), "{}\n");
    assert.equal(installerManagedDirectory(entry), root);
    // A development build (<repo>/dist/cli.js) has another layout, even next to a marker.
    const devEntry = path.join(root, "dist", "cli.js");
    mkdirSync(path.dirname(devEntry), { recursive: true });
    writeFileSync(devEntry, "");
    assert.equal(installerManagedDirectory(devEntry), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(installerManagedDirectory(path.join(os.tmpdir(), "repo", "dist", "cli.js")), undefined);
  assert.equal(installerManagedDirectory(path.join(os.tmpdir(), "cli", "dist", "index.js")), undefined);
  assert.equal(installerManagedDirectory(undefined), undefined);
});

test("removing the Installer PATH line keeps the rest of the profile and is idempotent", () => {
  const line = `case ":$PATH:" in *":/home/me/.codetour/bin:"*) ;; *) export PATH="/home/me/.codetour/bin:$PATH" ;; esac ${PATH_LINE_MARK}`;
  const profile = `export EDITOR=vim\n${line}\nalias ll='ls -l'\n`;
  const cleaned = removeInstallerPathLines(profile);
  assert.equal(cleaned, "export EDITOR=vim\nalias ll='ls -l'\n");
  assert.equal(removeInstallerPathLines(cleaned), cleaned);
  assert.equal(removeInstallerPathLines("export EDITOR=vim\n"), "export EDITOR=vim\n");
});

test("removing the Installer bin directory from a Windows Path keeps every other entry", () => {
  const bin = "C:\\Users\\Me\\AppData\\Local\\codetour\\bin";
  const value = `C:\\Tools;c:\\users\\me\\appdata\\local\\codetour\\bin\\;C:\\Other`;
  assert.equal(removeWindowsPathEntry(value, bin), "C:\\Tools;C:\\Other");
  assert.equal(removeWindowsPathEntry("C:\\Tools;C:\\Other", bin), "C:\\Tools;C:\\Other");
});
