import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { CodeTour, CodeTourStep } from "../store";
import { localHostPathStyle, parseHostFileUrl } from "../test/hostFileUrl";
import { stepDiffLinkData, stepDiffLinkSection } from "./stepDiffLink";

/**
 * The structured facts of a Step Diff Link (ADR 0048), the decision the ACP
 * block's Markdown section and the MCP App reader both render from.
 *
 * The expected labels and commands below are literals copied from the
 * section's guarded Markdown contract (`src/cli/acp/block.test.ts`): the data
 * seam must not drift from the section it used to be decided inside. The URLs
 * are read back through the independent panel simulator
 * (`src/test/hostFileUrl.ts`), never through the encoder that produced them.
 */

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-step-diff-link-data-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  mkdirSync(path.join(root, "src"), { recursive: true });
  writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 1;\nconst beta = 2;\n");
  writeFileSync(path.join(root, "src", "removed.ts"), "const removed = 1;\n");
  writeFileSync(path.join(root, "src", "old.ts"), "const before = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const baseRef = git("rev-parse", "HEAD");
  writeFileSync(
    path.join(root, "src", "example.ts"),
    "const alpha = 1;\nconst beta = 22;\nconst gamma = 3;\n"
  );
  rmSync(path.join(root, "src", "removed.ts"));
  renameSync(path.join(root, "src", "old.ts"), path.join(root, "src", "new.ts"));
  writeFileSync(path.join(root, "src", "new.ts"), "const before = 1;\nconst after = 2;\n");
  writeFileSync(path.join(root, "src", "created.ts"), "export const created = true;\n");
  git("add", "-A");
  git("commit", "-qm", "arrival");
  const ref = git("rev-parse", "HEAD");
  mkdirSync(path.join(root, ".tours"), { recursive: true });
  const tour = (steps: CodeTourStep[]): CodeTour => ({
    id: pathToFileURL(path.join(root, ".tours", "changes.tour")).toString(),
    title: "Changes",
    baseRef,
    ref,
    steps
  });
  return { root, baseRef, ref, tour };
}

/** The path a Host click would open, in the local file system's spelling. */
function openedPath(url: string): string {
  return path.normalize(parseHostFileUrl(url, localHostPathStyle()));
}

test("a Step that declares no comparison has no Step Diff Link data", () => {
  const { root, tour } = fixture();
  try {
    assert.deepEqual(
      stepDiffLinkData(root, tour([{ description: "plain", file: "src/example.ts" }]), 0),
      { kind: "none" }
    );
    assert.deepEqual(
      stepDiffLinkData(root, tour([{ description: "no file", display: "diff" }]), 0),
      { kind: "none" }
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an inaccessible commit is unavailable data naming the comparison, with no URL", () => {
  const { root, baseRef, tour } = fixture();
  try {
    const missing = "f".repeat(40);
    const data = stepDiffLinkData(
      root,
      { ...tour([{ description: "modified", file: "src/example.ts", display: "diff" }]), ref: missing },
      0
    );
    assert.equal(data.kind, "unavailable");
    if (data.kind !== "unavailable") return;
    assert.deepEqual(data.comparison, {
      baseFile: "src/example.ts", baseRef, file: "src/example.ts", ref: missing
    });
    assert.equal(
      data.label,
      "Step Diff Link — The comparison of src/example.ts between " + baseRef + " and " +
        missing + " is unavailable: Invalid persisted Git commit " + missing + "."
    );
    assert.ok(!("targetUrl" in data), "an unavailable comparison opens no link");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a ready comparison carries the label, both side URLs and the native-diff command", () => {
  const { root, baseRef, ref, tour } = fixture();
  try {
    const data = stepDiffLinkData(
      root,
      tour([{ description: "modified", file: "src/example.ts", display: "diff", line: 2 }]),
      0
    );
    assert.equal(data.kind, "ready");
    if (data.kind !== "ready") return;
    assert.deepEqual(data.comparison, {
      baseFile: "src/example.ts", baseRef, file: "src/example.ts", ref
    });
    assert.equal(
      data.label,
      "Step Diff Link — src/example.ts: base `" + baseRef.slice(0, 7) +
        "` → arrival `" + ref.slice(0, 7) + "`"
    );
    assert.equal(data.baseAbsent, false);
    assert.equal(data.arrivalAbsent, false);
    // The link opens the arrival side — the version the Step comments.
    assert.equal(data.targetUrl, data.arrivalUrl);
    assert.equal(
      data.command,
      "Native diff: `codetour --internal-open-step-diff .tours/changes.tour 1`"
    );
    // Both sides are the commits' own bytes, materialised under the Git
    // directory in the mirror this pair derives — read back through the
    // independent panel decoder.
    const pair = baseRef.slice(0, 7) + ".." + ref.slice(0, 7);
    const arrivalPath = openedPath(data.arrivalUrl);
    assert.ok(
      arrivalPath.endsWith(path.join(pair, "arrival", "src", "example.ts")),
      "arrival side of this pair's mirror: " + arrivalPath
    );
    assert.equal(
      readFileSync(arrivalPath, "utf8"),
      "const alpha = 1;\nconst beta = 22;\nconst gamma = 3;\n"
    );
    const basePath = openedPath(data.baseUrl);
    assert.ok(
      basePath.endsWith(path.join(pair, "base", "src", "example.ts")),
      "base side of this pair's mirror: " + basePath
    );
    assert.equal(readFileSync(basePath, "utf8"), "const alpha = 1;\nconst beta = 2;\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a creation names its empty base side and opens the arrival side", () => {
  const { root, baseRef, ref, tour } = fixture();
  try {
    const data = stepDiffLinkData(
      root,
      tour([{ description: "created", file: "src/created.ts", display: "diff" }]),
      0
    );
    assert.equal(data.kind, "ready");
    if (data.kind !== "ready") return;
    assert.equal(data.baseAbsent, true);
    assert.equal(data.arrivalAbsent, false);
    assert.equal(
      data.label,
      "Step Diff Link — src/created.ts: base `" + baseRef.slice(0, 7) +
        "` → arrival `" + ref.slice(0, 7) + "` — created in the arrival commit"
    );
    assert.equal(data.targetUrl, data.arrivalUrl);
    assert.equal(readFileSync(openedPath(data.baseUrl), "utf8"), "");
    assert.equal(
      readFileSync(openedPath(data.arrivalUrl), "utf8"),
      "export const created = true;\n"
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a deletion names its empty arrival side and opens the base side", () => {
  const { root, baseRef, ref, tour } = fixture();
  try {
    const data = stepDiffLinkData(
      root,
      tour([{ description: "deleted", file: "src/removed.ts", display: "diff" }]),
      0
    );
    assert.equal(data.kind, "ready");
    if (data.kind !== "ready") return;
    assert.equal(data.baseAbsent, false);
    assert.equal(data.arrivalAbsent, true);
    assert.equal(
      data.label,
      "Step Diff Link — src/removed.ts: base `" + baseRef.slice(0, 7) +
        "` → arrival `" + ref.slice(0, 7) + "` — absent from the arrival commit"
    );
    // The click opens the side that exists: the base side of a deletion.
    assert.equal(data.targetUrl, data.baseUrl);
    assert.equal(readFileSync(openedPath(data.baseUrl), "utf8"), "const removed = 1;\n");
    assert.equal(readFileSync(openedPath(data.arrivalUrl), "utf8"), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a rename compares the two declared paths, each side at its own path", () => {
  const { root, baseRef, ref, tour } = fixture();
  try {
    const data = stepDiffLinkData(
      root,
      tour([{
        description: "renamed", file: "src/new.ts", baseFile: "src/old.ts", display: "diff"
      }]),
      0
    );
    assert.equal(data.kind, "ready");
    if (data.kind !== "ready") return;
    assert.deepEqual(data.comparison, {
      baseFile: "src/old.ts", baseRef, file: "src/new.ts", ref
    });
    const pair = baseRef.slice(0, 7) + ".." + ref.slice(0, 7);
    const basePath = openedPath(data.baseUrl);
    assert.ok(basePath.endsWith(path.join(pair, "base", "src", "old.ts")), basePath);
    assert.equal(readFileSync(basePath, "utf8"), "const before = 1;\n");
    const arrivalPath = openedPath(data.arrivalUrl);
    assert.ok(arrivalPath.endsWith(path.join(pair, "arrival", "src", "new.ts")), arrivalPath);
    assert.equal(readFileSync(arrivalPath, "utf8"), "const before = 1;\nconst after = 2;\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the Markdown section is a pure rendering of the structured data", async () => {
  const { root, tour } = fixture();
  try {
    const readyTour = tour([{ description: "modified", file: "src/example.ts", display: "diff" }]);
    const ready = stepDiffLinkData(root, readyTour, 0);
    assert.equal(ready.kind, "ready");
    if (ready.kind === "ready") {
      assert.equal(
        await stepDiffLinkSection(root, readyTour, 0),
        "[" + ready.label + "](" + ready.targetUrl + ")\n" + ready.command
      );
    }

    const brokenTour = { ...readyTour, ref: "f".repeat(40) };
    const unavailable = stepDiffLinkData(root, brokenTour, 0);
    assert.equal(unavailable.kind, "unavailable");
    if (unavailable.kind === "unavailable") {
      assert.equal(await stepDiffLinkSection(root, brokenTour, 0), unavailable.label);
    }

    const plainTour = tour([{ description: "plain", file: "src/example.ts" }]);
    assert.deepEqual(stepDiffLinkData(root, plainTour, 0), { kind: "none" });
    assert.equal(await stepDiffLinkSection(root, plainTour, 0), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
