import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const workflowPath = path.resolve(import.meta.dirname, "../.github/workflows/test.yml");
const identityKeys = [
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL"
];

/** Read only the workflow's top-level scalar env entries; full YAML validation is separate. */
function workflowIdentity() {
  const identity = {};
  let inTopLevelEnv = false;
  for (const line of readFileSync(workflowPath, "utf8").split(/\r?\n/)) {
    if (line === "env:") {
      inTopLevelEnv = true;
      continue;
    }
    if (inTopLevelEnv && line.length > 0 && !/^\s/.test(line)) break;
    if (!inTopLevelEnv) continue;
    const match = line.match(/^  (GIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL)):\s*(.*?)\s*$/);
    if (!match) continue;
    const value = match[2];
    identity[match[1]] = value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
      ? value.slice(1, -1)
      : value;
  }
  return identity;
}

test("the Test workflow lets a clean fixture commit without ambient Git identity", () => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), "codetour-ci-identity-"));
  const root = path.join(temporary, "repo");
  const home = path.join(temporary, "home");
  const globalConfig = path.join(home, "global.gitconfig");
  const systemConfig = path.join(home, "system.gitconfig");
  mkdirSync(home);
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  // Empty identities and isolated config reproduce a clean hosted runner. The
  // workflow's ephemeral values, when present, are overlaid below.
  for (const key of identityKeys) env[key] = "";
  env.EMAIL = "";
  env.HOME = home;
  env.XDG_CONFIG_HOME = home;
  env.GIT_CONFIG_GLOBAL = globalConfig;
  env.GIT_CONFIG_SYSTEM = systemConfig;
  env.GIT_CONFIG_NOSYSTEM = "1";
  Object.assign(env, workflowIdentity());

  try {
    let result = spawnSync("git", ["init", "-q", root], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    writeFileSync(path.join(root, "fixture.txt"), "fixture\n");
    result = spawnSync("git", ["add", "-A"], { cwd: root, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    result = spawnSync("git", ["commit", "-qm", "base"], { cwd: root, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);

    const identity = execFileSync(
      "git",
      ["show", "-s", "--format=%an%x00%ae%x00%cn%x00%ce", "HEAD"],
      { cwd: root, env, encoding: "utf8" }
    ).trim();
    assert.equal(
      identity,
      "CodeTour CI\0codetour-ci@example.invalid\0CodeTour CI\0codetour-ci@example.invalid",
      "both author and committer use the ephemeral non-user identity"
    );
    assert.equal(existsSync(globalConfig), false, "the fixture writes no global Git config");
    assert.equal(existsSync(systemConfig), false, "the fixture writes no system Git config");
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test("root and CI script commands explicitly discover the identity regression", () => {
  const file = "test/ci-workflow.test.mjs";
  const packageJson = JSON.parse(
    readFileSync(path.resolve(import.meta.dirname, "../package.json"), "utf8")
  );
  assert.ok(
    packageJson.scripts.test.split(/\s+/).includes(file),
    "root npm test lists the identity regression explicitly"
  );

  const workflow = readFileSync(workflowPath, "utf8");
  const scriptCommands = [...workflow.matchAll(/^[ \t]*run: node --test (.+)$/gm)]
    .map(match => match[1])
    .filter(command => command.includes("test/copilot-hook.test.mjs"));
  assert.equal(scriptCommands.length, 2, "both the matrix and macOS Script tests are checked");
  for (const command of scriptCommands) {
    assert.ok(command.split(/\s+/).includes(file), "CI lists the identity regression: " + command);
  }
});
