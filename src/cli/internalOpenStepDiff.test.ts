import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { loadTour } from "../store/tourSchema";
import { canonicalWorkspacePath } from "../core/workspacePath";
import { runInternalOpenStepDiff } from "./internalOpenStepDiff";
import { stepDiffSnapshotDirectory } from "./stepDiffSnapshots";
import { ZED_UNAVAILABLE_MESSAGE } from "./openStepDiff";

/**
 * The product path the Step Diff Link can reach (spec #428, ticket #433):
 * `codetour --internal-open-step-diff <tour> <step> [workspace]`.
 *
 * The block names this command beside the link, because no click on Zed 1.33.0
 * can perform the launch (ADR 0048). So the command is the one reader-facing way
 * to the native diff, and it has to walk the whole sequence: the Tour's declared
 * commits, the two materialised sides, the pure plan and the single executor —
 * with a fake launcher, in process, so the argv is read back exactly.
 */

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

/** A repository with two commits and a Changes Tour over them. */
function changesWorkspace() {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-open-step-diff-"));
  git(root, "init", "-q");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.invalid");
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 1;\nconst beta = 2;\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const baseRef = git(root, "rev-parse", "HEAD");
  writeFileSync(
    path.join(root, "src", "example.ts"),
    "const alpha = 1;\nconst beta = 22;\nconst gamma = 3;\n"
  );
  git(root, "add", "-A");
  git(root, "commit", "-qm", "arrival");
  const ref = git(root, "rev-parse", "HEAD");
  const tourFile = path.join(root, ".tours", "changes.tour");
  mkdirSync(path.dirname(tourFile), { recursive: true });
  writeFileSync(
    tourFile,
    JSON.stringify({
      title: "Changes",
      baseRef,
      ref,
      steps: [
        { title: "The rule", description: "The rule gained a line.", file: "src/example.ts", display: "diff", line: 3 }
      ]
    })
  );
  return { root, baseRef, ref, tourFile };
}

test("the command opens the native diff on the Tour's two commits, at the Step's line", async () => {
  const { root, tourFile } = changesWorkspace();
  try {
    const launched: string[][] = [];
    await runInternalOpenStepDiff(
      [ path.relative(root, tourFile), "1", root ],
      {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    );

    assert.equal(launched.length, 1, "one click, one launch");
    const [ command, ...args ] = launched[0];
    assert.equal(command, "zed");
    assert.equal(args[0], "-e", "the existing window, because reuse is not the default here");
    assert.equal(args[1], "--diff");
    const basePath = args[2];
    const arrival = args[3];
    assert.ok(arrival.endsWith(":3"), `Expected the Step's line on the arrival side in: ${arrival}`);
    const arrivalPath = arrival.slice(0, -2);

    // Both sides are the commits' bytes, under the workspace's Git directory.
    assert.equal(readFileSync(basePath, "utf8"), "const alpha = 1;\nconst beta = 2;\n");
    assert.equal(
      readFileSync(arrivalPath, "utf8"),
      "const alpha = 1;\nconst beta = 22;\nconst gamma = 3;\n"
    );
    // Both sides in the one canonical form — the file system's own answer —
    // because the launched path comes from the command's canonical workspace
    // while this root is the temporary directory's own spelling: a symlinked
    // temporary directory, a Windows short name or a case difference would
    // otherwise fake a mismatch (ticket #448).
    assert.ok(
      canonicalWorkspacePath(basePath).startsWith(
        canonicalWorkspacePath(stepDiffSnapshotDirectory(root)) + path.sep
      ),
      `Expected the snapshot under the Git directory in: ${basePath}`
    );
    assert.equal(
      statSync(arrivalPath).mode & 0o777,
      0o444,
      "read-only is re-applied as an extra protection, not the guarantee itself"
    );
    assert.equal(path.basename(basePath), path.basename(arrivalPath), "one file name on both sides");

    // Stable from one click to the next: the same two paths, not a new copy.
    await runInternalOpenStepDiff(
      [ path.relative(root, tourFile), "1", root ],
      {
        zedAvailable: async () => true,
        execution: { spawn: async (cmd, argv) => void launched.push([ cmd, ...argv ]) }
      }
    );
    assert.deepEqual(launched[1], launched[0], "a second click reaches the same two files");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * The block prints two arguments, not three: a reader standing at the workspace
 * root copies `codetour --internal-open-step-diff .tours/changes.tour 1` and runs
 * it there (ADR 0048). So the command that works only with a hidden workspace
 * argument is the command the block does not print, and this is the invocation
 * that has to open the diff on a Tour filed where the product files them.
 */
test("the two-argument command the block prints opens the diff from the workspace root", async () => {
  const { root, tourFile } = changesWorkspace();
  const previousCwd = process.cwd();
  try {
    process.chdir(root);
    const launched: string[][] = [];
    await runInternalOpenStepDiff(
      // Exactly what the printed line names, and nothing more: the Tour's path
      // as the block spells it, relative to the root the reader stands in.
      [ path.relative(root, tourFile), "1" ],
      {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    );

    assert.equal(launched.length, 1, "the command as printed opens the diff");
    const [ , , , basePath, arrival ] = launched[0];
    const arrivalPath = arrival.slice(0, arrival.lastIndexOf(":3"));
    // The two sides are the Tour's commits, so the workspace the command
    // resolved is the one the Tour's commits live in — not the `.tours`
    // directory the Tour file happens to sit in.
    assert.equal(readFileSync(basePath, "utf8"), "const alpha = 1;\nconst beta = 2;\n");
    assert.equal(
      readFileSync(arrivalPath, "utf8"),
      "const alpha = 1;\nconst beta = 22;\nconst gamma = 3;\n"
    );
    assert.ok(
      canonicalWorkspacePath(basePath).startsWith(
        canonicalWorkspacePath(stepDiffSnapshotDirectory(root)) + path.sep
      ),
      `Expected the mirror under the workspace's Git directory in: ${basePath}`
    );
  } finally {
    process.chdir(previousCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test("the command purges what a previous process left, before it opens anything", async () => {
  const { root, tourFile } = changesWorkspace();
  try {
    const stale = path.join(stepDiffSnapshotDirectory(root), "dead..beef", "base", "src", "example.ts");
    mkdirSync(path.dirname(stale), { recursive: true });
    writeFileSync(stale, "stale\n");

    await runInternalOpenStepDiff(
      [ path.relative(root, tourFile), "1", root ],
      { zedAvailable: async () => true, execution: { spawn: async () => undefined } }
    );
    assert.equal(existsSync(stale), false, "a leftover from an ended process is purged at the start");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the launch is refused, with its message, when there is no diff to open", async () => {
  const { root, tourFile } = changesWorkspace();
  try {
    const launched: string[] = [];
    const launch = {
      zedAvailable: async () => true,
      execution: { spawn: async (command: string, args: string[]) => void launched.push(command + " " + args.join(" ")) }
    };
    // A Step the Tour does not hold.
    await assert.rejects(runInternalOpenStepDiff([ tourFile, "2", root ], launch), /There is no Step 2/);
    // A number that is not a position at all.
    await assert.rejects(runInternalOpenStepDiff([ tourFile, "second", root ], launch), /There is no Step/);
    assert.deepEqual(launched, [], "a Step that is not there opens nothing");

    // A Step that compares nothing has no diff to open.
    const plain = path.join(root, "plain.tour");
    writeFileSync(
      plain,
      JSON.stringify({ title: "Plain", steps: [ { title: "Just a file", file: "src/example.ts" } ] })
    );
    await assert.rejects(
      runInternalOpenStepDiff([ plain, "1", root ], launch),
      /compares nothing/
    );
    assert.deepEqual(launched, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a machine without the editor is one message, and nothing is launched", async () => {
  const { root, tourFile } = changesWorkspace();
  try {
    const launched: string[] = [];
    await assert.rejects(
      runInternalOpenStepDiff(
        [ tourFile, "1", root ],
        {
          zedAvailable: async () => false,
          execution: { spawn: async (command, args) => void launched.push(command + " " + args.join(" ")) }
        }
      ),
      new RegExp(ZED_UNAVAILABLE_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    );
    assert.deepEqual(launched, [], "an editor that is not there opens nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * The one line the block names is the one line this command answers: its two
 * positional arguments are the Tour file and the Step's displayed position.
 */
test("the command takes the Tour's file and the Step's displayed position", async () => {
  const { root, tourFile } = changesWorkspace();
  try {
    // The Tour the block names is loaded exactly as the other internal runners
    // load one: the file must exist and be a valid Tour.
    const loaded = loadTour(readFileSync(tourFile, "utf8"), pathToFileURL(tourFile).toString());
    assert.equal(loaded.steps.length, 1);
    await assert.rejects(runInternalOpenStepDiff([ path.join(root, "absent.tour"), "1", root ], {
      zedAvailable: async () => true,
      execution: { spawn: async () => undefined }
    }), /ENOENT|no such file/);
    await assert.rejects(runInternalOpenStepDiff([ tourFile ], {
      zedAvailable: async () => true,
      execution: { spawn: async () => undefined }
    }), /requires a Tour file, a Step number/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
