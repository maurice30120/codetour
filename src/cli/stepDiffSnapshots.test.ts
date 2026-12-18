import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ComparisonIdentity } from "codetour-agent-management";
import { canonicalWorkspacePath } from "../core/workspacePath";
import {
  materialiseStepDiff,
  purgeStepDiffSnapshots,
  stepDiffSnapshotDirectory,
  workspaceGitDirectory
} from "./stepDiffSnapshots";

/**
 * The Step Diff Link's two sides as the reader's editor opens them.
 *
 * The link compares the Tour's base and arrival commits, never the moving
 * worktree (ADR 0018), and Zed's diff editor takes two *paths*: so each side is
 * written once, under the workspace's own Git directory, in a mirror of the
 * relative path, with the same file name on both sides. Everything asserted
 * here is a real temporary repository and a real file on disk: what the reader
 * clicks is what these tests read back.
 */

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

/** Two commits over three files: a change, a creation and a deletion. */
function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-step-diff-"));
  git(root, "init", "-q");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.invalid");
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 1;\nconst beta = 2;\n");
  writeFileSync(path.join(root, "src", "added.ts"), "const gone = 1;\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const baseRef = git(root, "rev-parse", "HEAD");
  writeFileSync(
    path.join(root, "src", "example.ts"),
    "const alpha = 1;\nconst beta = 22;\nconst gamma = 3;\n"
  );
  writeFileSync(path.join(root, "src", "created.ts"), "export const created = true;\n");
  rmSync(path.join(root, "src", "added.ts"));
  git(root, "add", "-A");
  git(root, "commit", "-qm", "arrival");
  const ref = git(root, "rev-parse", "HEAD");
  return { root, baseRef, ref };
}

function comparison(baseRef: string, ref: string, file: string): ComparisonIdentity {
  return { baseFile: file, baseRef, file, ref };
}

/**
 * Both sides of a comparison are materialised from its commits alone: a
 * modified worktree cannot reach the diff the reader is shown, and the two
 * paths are a mirror of the relative path with one file name shared by both
 * sides.
 */
test("a comparison is materialised from its commits, in a mirror of the relative path", () => {
  const { root, baseRef, ref } = fixture();
  try {
    const plan = materialiseStepDiff(root, comparison(baseRef, ref, "src/example.ts"));

    assert.equal(plan.kind, "materialised", `Expected both sides written: ${JSON.stringify(plan)}`);
    if (plan.kind !== "materialised") return;

    // The commit the reader's diff compares, not the worktree's version: the
    // file on disk is edited after the arrival commit and must not be read.
    writeFileSync(path.join(root, "src", "example.ts"), "const worktreeOnly = true;\n");
    assert.equal(readFileSync(plan.basePath, "utf8"), "const alpha = 1;\nconst beta = 2;\n");
    assert.equal(
      readFileSync(plan.arrivalPath, "utf8"),
      "const alpha = 1;\nconst beta = 22;\nconst gamma = 3;\n",
      "the arrival side is the commit's bytes, never the edited worktree's"
    );

    // A mirror of the relative path, one directory per side, one file name.
    assert.equal(path.basename(plan.basePath), "example.ts");
    assert.equal(path.basename(plan.arrivalPath), "example.ts");
    assert.ok(plan.basePath.endsWith(path.join(baseRef.slice(0, 7) + ".." + ref.slice(0, 7), "base", "src", "example.ts")));
    assert.ok(plan.arrivalPath.endsWith(path.join(baseRef.slice(0, 7) + ".." + ref.slice(0, 7), "arrival", "src", "example.ts")));

    // Under the workspace's own Git directory, where nothing shows up in
    // `git status` and the editor is already allowed to read.
    const gitDirectory = execFileSync("git", ["rev-parse", "--git-dir"], { cwd: root, encoding: "utf8" }).trim();
    assert.ok(
      plan.basePath.startsWith(path.resolve(root, gitDirectory) + path.sep),
      `Expected the snapshot under the Git directory in: ${plan.basePath}`
    );

    // Read-only is an extra protection; the guarantee is the compare-and-
    // restore every opening performs (spec #446).
    assert.equal(statSync(plan.basePath).mode & 0o777, 0o444);
    assert.equal(statSync(plan.arrivalPath).mode & 0o777, 0o444);

    // Stable across clicks: the same pair and path answer the same paths.
    const again = materialiseStepDiff(root, comparison(baseRef, ref, "src/example.ts"));
    assert.deepEqual(again, plan, "a second click materialises the same two paths");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * The same file name on both sides is what makes the editor's diff readable;
 * the base stays on the left by the argument order the caller uses, and the
 * two sides never share a path.
 */
test("both sides keep the file name and live in their own side directory", () => {
  const { root, baseRef, ref } = fixture();
  try {
    const plan = materialiseStepDiff(root, comparison(baseRef, ref, "src/example.ts"));
    if (plan.kind !== "materialised") throw new Error(plan.message);
    assert.notEqual(plan.basePath, plan.arrivalPath);
    // One parent directory, and the side directory is the only thing that
    // differs: the two sides mirror the same relative path under the same
    // commit pair. Spelled with `path` rather than a separator of one platform,
    // because CI compiles and runs this suite on Windows too.
    const baseSide = path.dirname(path.dirname(plan.basePath));
    const arrivalSide = path.dirname(path.dirname(plan.arrivalPath));
    assert.equal(
      path.dirname(baseSide),
      path.dirname(arrivalSide),
      "both sides live under one parent directory"
    );
    assert.deepEqual(
      [ path.basename(baseSide), path.basename(arrivalSide) ],
      [ "base", "arrival" ],
      "the side directory's name is the only thing the two sides differ in"
    );
    assert.ok(plan.basePath.includes(path.sep + "base" + path.sep));
    assert.ok(plan.arrivalPath.includes(path.sep + "arrival" + path.sep));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Binary content has to survive the round trip: a PNG read through a UTF-8
 * decode would be corrupted, so the snapshot writer carries bytes.
 */
test("a binary side is written byte for byte", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-step-diff-bin-"));
  try {
    git(root, "init", "-q");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.invalid");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);
    writeFileSync(path.join(root, "logo.png"), bytes);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    const baseRef = git(root, "rev-parse", "HEAD");
    writeFileSync(path.join(root, "logo.png"), Buffer.concat([bytes, Buffer.from([0x01, 0x02])]));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "arrival");
    const ref = git(root, "rev-parse", "HEAD");

    const plan = materialiseStepDiff(root, comparison(baseRef, ref, "logo.png"));
    if (plan.kind !== "materialised") throw new Error(plan.message);
    assert.deepEqual(readFileSync(plan.basePath), bytes, "the base side is the commit's bytes");
    assert.deepEqual(
      readFileSync(plan.arrivalPath),
      Buffer.concat([bytes, Buffer.from([0x01, 0x02])]),
      "the arrival side is the commit's bytes"
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A side Git confirms missing from its commit is a creation or a deletion, and
 * it is materialised as an empty document so the comparison stays openable —
 * the same reading ADR 0018 gives a diff Step — while the plan says which side
 * is absent so the link can state it. A side that cannot be resolved is never
 * replaced by another version of the file: the comparison is unavailable and
 * the message names the commits it would have compared (ADR 0043).
 */
test("a confirmed-absent side is empty and named, an unresolvable one is unavailable", () => {
  const { root, baseRef, ref } = fixture();
  try {
    const creation = materialiseStepDiff(root, comparison(baseRef, ref, "src/created.ts"));
    if (creation.kind !== "materialised") throw new Error(creation.message);
    assert.equal(creation.baseAbsent, true, "the base commit does not hold the created file");
    assert.equal(creation.arrivalAbsent, false);
    assert.equal(readFileSync(creation.basePath, "utf8"), "", "an absent side is an empty document");
    assert.equal(readFileSync(creation.arrivalPath, "utf8"), "export const created = true;\n");

    const deletion = materialiseStepDiff(root, comparison(baseRef, ref, "src/added.ts"));
    if (deletion.kind !== "materialised") throw new Error(deletion.message);
    assert.equal(deletion.arrivalAbsent, true);
    assert.equal(deletion.baseAbsent, false);
    assert.equal(readFileSync(deletion.basePath, "utf8"), "const gone = 1;\n");
    assert.equal(readFileSync(deletion.arrivalPath, "utf8"), "", "an absent side is an empty document");

    // A commit that does not exist is never another version of the file, and
    // the sentence is the one the other readers show verbatim.
    const missingCommit = materialiseStepDiff(
      root,
      comparison("0123456789012345678901234567890123456789", ref, "src/example.ts")
    );
    assert.equal(missingCommit.kind, "unavailable");
    if (missingCommit.kind === "unavailable") {
      assert.match(missingCommit.message, /^The comparison of src\/example\.ts between /);
      assert.match(missingCommit.message, /0123456789012345678901234567890123456789/);
      assert.match(missingCommit.message, new RegExp(ref));
    }

    // A declared base file the base commit does not hold is refused, exactly
    // as a diff Step refuses it: a rename whose original is missing is not a
    // creation.
    const declaredMissing = materialiseStepDiff(root, {
      baseFile: "src/never-existed.ts", baseRef, file: "src/example.ts", ref
    });
    assert.equal(declaredMissing.kind, "unavailable");
    if (declaredMissing.kind === "unavailable") {
      assert.match(declaredMissing.message, /src\/never-existed\.ts/);
      assert.match(declaredMissing.message, /never-existed|not in/);
    }

    // Nothing to compare at all is unavailable too, never an empty pair.
    const nothing = materialiseStepDiff(root, { baseFile: "src/none.ts", baseRef, file: "src/none.ts", ref });
    assert.equal(nothing.kind, "unavailable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * The snapshots die with the Tour and, failing that, at the next start: a
 * process that ends without closing leaves a tree that the next start purges,
 * and a purge removes the whole mirror rather than a remembered list of files.
 */
test("a purge removes the mirror, and the tree lives under the Git directory", () => {
  const { root, baseRef, ref } = fixture();
  try {
    const plan = materialiseStepDiff(root, comparison(baseRef, ref, "src/example.ts"));
    if (plan.kind !== "materialised") throw new Error(plan.message);
    const directory = stepDiffSnapshotDirectory(root);
    assert.ok(existsSync(plan.basePath));
    assert.ok(
      directory.startsWith(workspaceGitDirectory(root)),
      "the mirror lives under the workspace's Git directory"
    );

    purgeStepDiffSnapshots(root);
    assert.equal(existsSync(directory), false, "a purge removes the whole mirror");
    assert.equal(existsSync(plan.basePath), false);
    // A purge of a workspace that materialised nothing is not a failure.
    purgeStepDiffSnapshots(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A leave-over from a process that ended without closing is purged at the next
 * start, and the workspace's Git directory is the one it really uses — in a
 * linked worktree that is the worktree's own directory, not the common one.
 */
test("the Git directory is the worktree's own, and a start purges what is left", () => {
  const { root, baseRef, ref } = fixture();
  try {
    const gitDirectory = workspaceGitDirectory(root);
    assert.ok(path.isAbsolute(gitDirectory), `Expected an absolute Git directory: ${gitDirectory}`);
    assert.equal(gitDirectory, path.resolve(root, ".git"));

    // What a killed process leaves behind.
    const leftover = path.join(stepDiffSnapshotDirectory(root), "dead..beef", "base", "src", "example.ts");
    mkdirSync(path.dirname(leftover), { recursive: true });
    writeFileSync(leftover, "stale\n");
    purgeStepDiffSnapshots(root);
    assert.equal(existsSync(leftover), false);

    // A linked worktree keeps its own Git directory under the common one.
    const linked = mkdtempSync(path.join(os.tmpdir(), "codetour-step-diff-wt-"));
    try {
      git(root, "worktree", "add", "-q", linked, "-b", "linked-branch");
      const worktreeDirectory = workspaceGitDirectory(linked);
      // Both sides in the one canonical form: Git answers the worktree's
      // directory in its own spelling, and a plain realpath does not expand a
      // Windows short name, so a raw prefix compare can fake a mismatch.
      assert.ok(
        canonicalWorkspacePath(worktreeDirectory).startsWith(
          canonicalWorkspacePath(path.join(gitDirectory, "worktrees")) + path.sep
        ),
        `Expected the worktree's own Git directory in: ${worktreeDirectory}`
      );
      const linkedPlan = materialiseStepDiff(linked, comparison(baseRef, ref, "src/example.ts"));
      assert.equal(linkedPlan.kind, "materialised");
      if (linkedPlan.kind === "materialised") {
        assert.ok(linkedPlan.basePath.startsWith(worktreeDirectory), "the mirror follows the worktree");
      }
    } finally {
      rmSync(linked, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A process that ends without closing must not leave a mirror behind, and a
 * mirror an editor is already reading must survive that same exit.
 *
 * Both are asserted in a real child process, because that is the only place the
 * difference shows: the child materialises, then exits — once without saying
 * anything, once after handing the files to an editor.
 */
test("an ending process purges a mirror nobody read, and leaves one an editor holds", () => {
  const { root, baseRef, ref } = fixture();
  const module = path.join(__dirname, "stepDiffSnapshots.js");
  const comparisonJson = JSON.stringify({ baseFile: "src/example.ts", baseRef, file: "src/example.ts", ref });
  const child = (body: string) =>
    execFileSync(process.execPath, [ "-e", `
      const snapshots = require(${JSON.stringify(module)});
      const plan = snapshots.materialiseStepDiff(process.cwd(), ${comparisonJson});
      if (plan.kind !== "materialised") { console.error(plan.message); process.exit(3); }
      ${body}
    ` ], { cwd: root, encoding: "utf8", stdio: [ "ignore", "pipe", "pipe" ] });
  try {
    const directory = stepDiffSnapshotDirectory(root);

    // A process killed after materialising, before any Tour closes.
    child("");
    assert.equal(
      existsSync(directory),
      false,
      "a process that ends without closing leaves no mirror behind"
    );

    // A process that handed the two files to the editor: the editor reads them
    // after the process is gone, so they stay for the close or the next start.
    child("snapshots.releaseStepDiffSnapshots(process.cwd());");
    assert.ok(existsSync(directory), "a mirror an editor is reading survives the exit");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * The guarantee a repeated click rests on (spec #446): the path is derived from
 * the commit pair and the relative path alone, and before every opening the
 * bytes on disk are compared to the commit's and restored when they changed.
 * The read-only permission is an extra protection, not the guarantee itself — a
 * buffer can be modified and saved once the permission is taken away, and the
 * next opening must still answer the commit's bytes, whatever the mirror holds
 * and however the worktree has moved.
 */
test("a snapshot changed between openings is compared to its commit and restored", () => {
  const { root, baseRef, ref } = fixture();
  const base = "const alpha = 1;\nconst beta = 2;\n";
  const arrival = "const alpha = 1;\nconst beta = 22;\nconst gamma = 3;\n";
  try {
    const first = materialiseStepDiff(root, comparison(baseRef, ref, "src/example.ts"));
    if (first.kind !== "materialised") throw new Error(first.message);

    // A buffer modified and saved over the snapshot: the read-only permission
    // is taken away first, as any writer has to do.
    chmodSync(first.basePath, 0o666);
    writeFileSync(first.basePath, "const tampered = true;\n");
    // The worktree moves as well: neither it nor the mirror may reach the
    // next opening.
    writeFileSync(path.join(root, "src", "example.ts"), "const worktreeOnly = true;\n");

    const second = materialiseStepDiff(root, comparison(baseRef, ref, "src/example.ts"));
    if (second.kind !== "materialised") throw new Error(second.message);
    assert.deepEqual(second, first, "the next opening reaches the same two paths");
    assert.equal(
      readFileSync(second.basePath, "utf8"),
      base,
      "the modified side is restored to its commit's bytes"
    );
    assert.equal(readFileSync(second.arrivalPath, "utf8"), arrival);
    assert.equal(
      statSync(second.basePath).mode & 0o777,
      0o444,
      "the read-only protection is re-applied"
    );

    // A side deleted outright is written again from its commit.
    chmodSync(second.arrivalPath, 0o666);
    rmSync(second.arrivalPath);
    const third = materialiseStepDiff(root, comparison(baseRef, ref, "src/example.ts"));
    if (third.kind !== "materialised") throw new Error(third.message);
    assert.equal(
      readFileSync(third.arrivalPath, "utf8"),
      arrival,
      "a deleted side is written again from its commit"
    );

    // A path occupied by something that is not the side at all is replaced by
    // the side: the mirror is scratch space, so whatever it holds is compared
    // and restored, never trusted and never fatal to the opening.
    chmodSync(third.basePath, 0o666);
    rmSync(third.basePath);
    mkdirSync(third.basePath);
    const fourth = materialiseStepDiff(root, comparison(baseRef, ref, "src/example.ts"));
    if (fourth.kind !== "materialised") throw new Error(fourth.message);
    assert.equal(statSync(fourth.basePath).isFile(), true, "the squatting directory is replaced by a file");
    assert.equal(
      readFileSync(fourth.basePath, "utf8"),
      base,
      "a squatting directory is replaced by the commit's bytes"
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Two worktrees of one repository are two workspaces (spec #446): each mirror
 * lives under its own worktree's Git directory, so the purge a reading starts
 * with, the one the Tour's close runs, and the one the command runs before
 * opening remove only what their own worktree wrote — never the files of
 * another worktree of the same repository.
 */
test("a purge in one worktree leaves the other worktree's mirror intact", () => {
  const { root, baseRef, ref } = fixture();
  const linked = mkdtempSync(path.join(os.tmpdir(), "codetour-step-diff-wt-"));
  try {
    git(root, "worktree", "add", "-q", linked, "-b", "linked-branch");
    const mainPlan = materialiseStepDiff(root, comparison(baseRef, ref, "src/example.ts"));
    const linkedPlan = materialiseStepDiff(linked, comparison(baseRef, ref, "src/example.ts"));
    if (mainPlan.kind !== "materialised") throw new Error(mainPlan.message);
    if (linkedPlan.kind !== "materialised") throw new Error(linkedPlan.message);
    assert.notEqual(mainPlan.basePath, linkedPlan.basePath, "two worktrees, two mirrors");

    // The purge a new reading starts with removes this worktree's mirror only.
    purgeStepDiffSnapshots(root);
    assert.equal(existsSync(mainPlan.basePath), false, "the purged worktree loses its own mirror");
    assert.ok(
      existsSync(linkedPlan.basePath),
      "the other worktree's mirror survives the purge"
    );
    assert.equal(readFileSync(linkedPlan.basePath, "utf8"), "const alpha = 1;\nconst beta = 2;\n");

    // And the same purge run in the linked worktree spares the main one.
    const mainAgain = materialiseStepDiff(root, comparison(baseRef, ref, "src/example.ts"));
    if (mainAgain.kind !== "materialised") throw new Error(mainAgain.message);
    purgeStepDiffSnapshots(linked);
    assert.equal(existsSync(linkedPlan.basePath), false, "the linked worktree loses its own mirror");
    assert.ok(
      existsSync(mainAgain.basePath),
      "the main worktree's mirror survives the linked worktree's purge"
    );
  } finally {
    rmSync(linked, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * The exit purge is the one moment several workspaces are purged in one
 * process, so it is the one that could reach another worktree's files (spec
 * #446). Each root goes through its own Git directory: a mirror an editor
 * holds survives the exit with its commit's bytes, while the same process's
 * other worktree — whose mirror nobody holds — is cleaned, and only it.
 */
test("an ending process purges each worktree's own mirror and spares the one an editor holds", () => {
  const { root, baseRef, ref } = fixture();
  const linked = mkdtempSync(path.join(os.tmpdir(), "codetour-step-diff-wt-"));
  const module = path.join(__dirname, "stepDiffSnapshots.js");
  const comparisonJson = JSON.stringify({ baseFile: "src/example.ts", baseRef, file: "src/example.ts", ref });
  try {
    git(root, "worktree", "add", "-q", linked, "-b", "linked-branch");
    execFileSync(process.execPath, [ "-e", `
      const snapshots = require(${JSON.stringify(module)});
      const comparison = ${comparisonJson};
      const main = snapshots.materialiseStepDiff(${JSON.stringify(root)}, comparison);
      const linked = snapshots.materialiseStepDiff(${JSON.stringify(linked)}, comparison);
      if (main.kind !== "materialised" || linked.kind !== "materialised") process.exit(3);
      // The main worktree's mirror is handed to an editor; the linked one is not.
      snapshots.releaseStepDiffSnapshots(${JSON.stringify(root)});
    ` ], { cwd: root, encoding: "utf8", stdio: [ "ignore", "pipe", "pipe" ] });

    // The handed-off mirror survives the exit, with its commit's bytes.
    const mainDirectory = stepDiffSnapshotDirectory(root);
    assert.ok(existsSync(mainDirectory), "a mirror an editor holds survives the exit");
    const surviving = path.join(
      mainDirectory, baseRef.slice(0, 7) + ".." + ref.slice(0, 7), "base", "src", "example.ts"
    );
    assert.equal(readFileSync(surviving, "utf8"), "const alpha = 1;\nconst beta = 2;\n");

    // The linked worktree's mirror, which nobody holds, is purged — and only it.
    assert.equal(
      existsSync(stepDiffSnapshotDirectory(linked)),
      false,
      "the exit purge removes the mirror of the worktree nobody holds"
    );
  } finally {
    rmSync(linked, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
