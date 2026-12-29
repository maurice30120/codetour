import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The local installer is a POSIX shell script; Windows uses the release Installer.
const script = path.resolve(import.meta.dirname, "../scripts/install-local.sh");
const skip = process.platform === "win32" ? "the local installer is a POSIX shell script" : false;

function run(...args) {
  return spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, CODETOUR_SKIP_VSCODE: "", CODETOUR_VSCODE: "/nonexistent/code" }
  });
}

test("the local installer is executable and refuses an unknown option", { skip }, () => {
  assert.ok(statSync(script).mode & 0o111, "install-local.sh must be executable");
  const refused = run("--nope");
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /Usage: scripts\/install-local\.sh/);
});

test("--help names every target and every option", { skip }, () => {
  const helped = run("--help");
  assert.equal(helped.status, 0);
  for (const option of ["--pi", "--copilot", "--vscode", "--standalone", "--verify", "--dry-run"]) {
    assert.ok(helped.stdout.includes(option), `--help must document ${option}`);
  }
});

test("--dry-run prints the whole local flow and writes nothing", { skip }, () => {
  const archive = mkdtempSync(path.join(os.tmpdir(), "install-local-archive-"));
  rmSync(archive, { recursive: true, force: true });

  const planned = run("--dry-run", `--standalone=${archive}`, "--verify");
  assert.equal(planned.status, 0, planned.stderr);
  const out = planned.stdout;

  // The embedded sources are regenerated before the build so the installed
  // reader never serves the previous revision's plugins and review skill.
  // The removed web reader has no embed step left (ticket #459): the web
  // assets script was deleted with the renderer in PR #458, and rerunning it
  // would fail the whole install under `set -e`.
  assert.match(out, /run embed:copilot-plugin/);
  assert.match(out, /run embed:pi-plugin/);
  assert.doesNotMatch(out, /embed:web-assets/);
  assert.match(out, /run embed:review-skill/);
  assert.match(out, /run (package|build)$/m);
  assert.match(out, /--install-extension/);
  assert.match(out, /--install pi/);
  assert.match(out, /--install copilot/);
  assert.match(out, /run check:fast/);
  assert.match(out, /run package:standalone -- --output/);
  assert.doesNotMatch(out, /--renderer web/);
  assert.equal(existsSync(archive), false, "a dry run must not build the archive");
});

test("a selector narrows the run to the host it names", { skip }, () => {
  const piOnly = run("--pi", "--dry-run");
  assert.equal(piOnly.status, 0, piOnly.stderr);
  assert.ok(piOnly.stdout.includes("--install pi"));
  assert.equal(piOnly.stdout.includes("--install copilot"), false);

  const vscodeOnly = run("--vscode", "--dry-run");
  assert.equal(vscodeOnly.status, 0, vscodeOnly.stderr);
  assert.ok(vscodeOnly.stdout.includes("--install-extension"));
  assert.equal(vscodeOnly.stdout.includes("--install pi"), false);

  assert.equal(run("--pi", "--copilot").status, 2, "two targets are refused");
});
