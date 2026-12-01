import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The POSIX Installer's pure helpers, sourced without running main().
const script = path.resolve(import.meta.dirname, "../scripts/install-latest.sh");
const skip = process.platform === "win32" ? "the POSIX Installer is not used on Windows" : false;
const fixture = mkdtempSync(path.join(os.tmpdir(), "codetour-installer-"));
after(() => rmSync(fixture, { recursive: true, force: true }));

function helper(body, env = {}) {
  return spawnSync("sh", ["-c", `. "$INSTALLER"; ${body}`], {
    encoding: "utf8",
    env: { ...process.env, HOME: fixture, ...env, INSTALLER: script, CODETOUR_INSTALLER_SOURCE_ONLY: "1" }
  });
}

test("verify_checksum accepts a listed match and refuses a mismatch or a missing entry", { skip }, () => {
  const asset = path.join(fixture, "codetour-cli-linux-x64-1.0.0.tar.gz");
  writeFileSync(asset, "archive");
  const digest = createHash("sha256").update("archive").digest("hex");
  const sums = path.join(fixture, "SHA256SUMS");
  writeFileSync(sums, `${"0".repeat(64)}  other.vsix\n${digest}  codetour-cli-linux-x64-1.0.0.tar.gz\n`);
  const verify = (name) => helper(`verify_checksum "${sums}" "${asset}" "${name}"`);

  assert.equal(verify("codetour-cli-linux-x64-1.0.0.tar.gz").status, 0);
  const missing = verify("codetour-cli-linux-arm64-1.0.0.tar.gz");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /lists no checksum for codetour-cli-linux-arm64/);
  const mismatch = verify("other.vsix");
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /Checksum mismatch for other\.vsix/);
});

test("add_path_line writes one marked line, once, and replaces an older one", { skip }, () => {
  const profile = path.join(fixture, ".zshrc");
  writeFileSync(profile, "alias ll='ls -l'");
  for (let run = 0; run < 2; run += 1) {
    assert.equal(helper(`add_path_line "${profile}" "${fixture}/.codetour/bin"`).status, 0);
  }
  let lines = readFileSync(profile, "utf8").split("\n");
  assert.equal(lines[0], "alias ll='ls -l'");
  assert.equal(lines.filter((line) => line.endsWith("# Added by the CodeTour Installer")).length, 1);

  assert.equal(helper(`add_path_line "${profile}" "/elsewhere/bin"`).status, 0);
  lines = readFileSync(profile, "utf8").split("\n").filter((line) => line.includes("CodeTour Installer"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /export PATH="\/elsewhere\/bin:\$PATH"/);

  const shell = spawnSync("sh", ["-c", `PATH=/usr/bin; . "${profile}"; . "${profile}"; printf %s "$PATH"`], { encoding: "utf8" });
  assert.equal(shell.stdout, "/elsewhere/bin:/usr/bin");
});

test("shell_profiles picks the profiles of the user's shell", { skip }, () => {
  const profiles = (shell) => helper(`shell_profiles "${shell}"`).stdout.trim().split("\n");
  assert.deepEqual(profiles("/bin/zsh"), [path.join(fixture, ".zshrc")]);
  assert.deepEqual(profiles("/bin/bash"), [path.join(fixture, ".bashrc"), path.join(fixture, ".profile")]);
  writeFileSync(path.join(fixture, ".bash_profile"), "");
  assert.deepEqual(profiles("/bin/bash"), [path.join(fixture, ".bashrc"), path.join(fixture, ".bash_profile")]);
  assert.deepEqual(profiles("/bin/dash"), [path.join(fixture, ".profile")]);
});
