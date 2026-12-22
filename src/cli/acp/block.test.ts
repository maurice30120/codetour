import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MAIN_TOUR_FILES, SUB_TOUR_DIRECTORIES } from "../../core/tourDiscovery";
import { canonicalWorkspacePath } from "../../core/workspacePath";
import type { CodeTour } from "../../store";
import {
  GATEWAY,
  hostFileTargetPath,
  linkTarget,
  readHostFileTarget,
  withoutHostFileTargets
} from "../../test/codeLinkTargets";
import { emptyWorkspaceBlock, stepBlock, stepBlockWithDiffLink } from "./block";
import { runInternalOpenStepDiff } from "../internalOpenStepDiff";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lO0AAAAASUVORK5CYII=",
  "base64"
);

const FLOWCHART = ["flowchart TD", "    Client --> Gateway", "    Gateway --> Service"].join("\n");

const DESCRIPTION = [
  "The request flows through three layers:",
  "",
  "**Diagram — Request lifecycle**",
  "",
  "```mermaid",
  FLOWCHART,
  "```",
  "",
  "![Architecture](images/tiny.png)",
  "",
  "See [the gateway](src/gateway.ts#L12)."
].join("\n");

const ARCHITECTURE: CodeTour = {
  id: "file:///architecture.tour",
  title: "Architecture",
  description: "How the reader is built",
  steps: [
    { title: "Introduction", description: "Welcome." },
    { title: "The reader", description: DESCRIPTION },
    { description: "A Step with no title." }
  ]
};

/** A real workspace holding the image and the code file `DESCRIPTION` references. */
function workspace(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-step-block-"));
  mkdirSync(path.join(root, "images"));
  writeFileSync(path.join(root, "images", "tiny.png"), TINY_PNG);
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "gateway.ts"), GATEWAY);
  return root;
}

/**
 * The block a Host reads when the workspace it opened holds no Tour. It is the
 * only content of the session in that case, so it carries the whole answer: it
 * names every place CodeTour looks and points at the one documented way of
 * generating a Tour, without restating it.
 */
test("the empty-workspace block names every Tour location and the generation path", () => {
  const block = emptyWorkspaceBlock();

  // The locations come from the discovery constants, so the block cannot drift
  // from what discovery actually reads.
  for (const directory of SUB_TOUR_DIRECTORIES) {
    assert.ok(block.includes("`" + directory + "/`"), `the block names ${directory}`);
  }
  for (const file of MAIN_TOUR_FILES) {
    assert.ok(block.includes("`" + file + "`"), `the block names ${file}`);
  }

  // How to generate one: the shipped skill, its two creation commands, and the
  // ADR that decides why that is the method.
  assert.match(block, /`codetour-generate` skill/);
  assert.match(block, /create-project-tour/);
  assert.match(block, /create-changes-tour/);
  assert.match(block, /ADR 0038/);

  // Nothing about the machine, the moment or the reader leaks in: the same
  // workspace always reads the same block, on every platform and every run.
  assert.equal(emptyWorkspaceBlock(), block);
  assert.doesNotMatch(block, /\/Users\/|\/home\/|[A-Za-z]:\\/);
  assert.doesNotMatch(block, /\d{4}-\d{2}-\d{2}T\d{2}:/);
});

/**
 * The block a Step change writes into the panel. The reader learns where they
 * are and what the Step says in one read, with nothing to ask for: one heading
 * carrying the position and the title, then the description — the Mermaid
 * fence left for this Host to draw, the code links resolved into the Host
 * file URLs a click can open — then a rule that ends the block.
 */
test("a Step Block reads as one heading carrying its position and title, its description, then a rule", async () => {
  const root = workspace();
  try {
    const block = await stepBlock(root, ARCHITECTURE, 1);

    // One scannable line: the position and the title joined by the em dash the
    // rest of the Tour's captions use, instead of a heading with a stray number
    // alone under it.
    assert.equal(
      block.split("\n")[0],
      "## 2 / 3 — The reader",
      `Expected the position and the title in one heading in:\n${block}`
    );
    assert.ok(
      !block.split("\n").includes("2 / 3"),
      `Expected no position alone on a line of its own in:\n${block}`
    );
    const heading = block.indexOf("## 2 / 3 — The reader");
    const description = block.indexOf("The request flows through three layers:");
    assert.ok(heading >= 0, `Expected the Step's heading in:\n${block}`);
    assert.ok(description > heading, `Expected the description under the heading in:\n${block}`);

    // The rule that ends the block, so a transcript of twelve Steps reads as
    // twelve blocks rather than one run-on column of text.
    assert.ok(
      block.endsWith("\n\n---"),
      `Expected a horizontal rule closing the block in:\n${block}`
    );

    // The description is the author's, not a rendering of it: the Mermaid fence
    // is left for the Host to draw.
    assert.ok(
      block.includes("```mermaid\n" + FLOWCHART + "\n```"),
      `Expected the author's fenced source in:\n${block}`
    );
    assert.ok(!block.includes("data:image/svg+xml"), "the Host draws the diagram itself");

    // The code link is resolved before emission into the Host file URL of the
    // file it names, its declared position in the agent panel's `#L…` form,
    // read back the way the panel's file handler decodes it (ticket #448).
    const target = linkTarget(block, "the gateway");
    assert.ok(target.startsWith("file://"), `Expected a Host file URL in:\n${block}`);
    assert.ok(target.endsWith("#L12"), `Expected the declared position in: ${target}`);
    assert.equal(
      readHostFileTarget(target),
      GATEWAY,
      "the click opens the file the author named"
    );
    assert.equal(
      readHostFileTarget(target).split("\n")[11],
      "export const gateway = \"hop\";",
      "the click opens it at the declared line"
    );

    // A local image no Host could read for itself is still resolved here.
    assert.ok(
      block.includes("![Architecture](data:image/png;base64," + TINY_PNG.toString("base64") + ")"),
      `Expected the local image resolved against the workspace in:\n${block}`
    );

    // Nothing of the moment or the reader enters the block; the workspace path
    // appears only inside the Host file URLs of the workspace's own files.
    assert.ok(
      !withoutHostFileTargets(block).includes(root),
      "the workspace path appears only inside resolved Host file URLs"
    );
    assert.equal(await stepBlock(root, ARCHITECTURE, 1), block, "the same Step reads the same block");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A Step the author left untitled, and one they left without a description,
 * still read as a block: the reader's fallback title in a heading that carries
 * the position, and, under a Step with nothing to say, the rule alone.
 */
test("a Step with no title carries its number in the heading, and no description leaves a heading and its rule", async () => {
  const root = workspace();
  try {
    const untitled = await stepBlock(root, ARCHITECTURE, 2);
    assert.equal(
      untitled.split("\n")[0],
      "## 3 / 3 — Step 3",
      "the reader's own fallback title, beside the position"
    );
    assert.ok(
      untitled.endsWith("A Step with no title.\n\n---"),
      `Expected the description then the rule in:\n${untitled}`
    );

    const undescribed: CodeTour = {
      id: "file:///bare.tour",
      title: "Bare",
      steps: [{ title: "Nothing to say", description: "" }]
    };
    const bare = await stepBlock(root, undescribed, 0);
    assert.equal(
      bare,
      "## 1 / 1 — Nothing to say\n\nFirst visit.\n\n---",
      "an empty description adds no section, but never withholds the rule"
    );
    assert.ok(!bare.includes("\n\n\n"), `Expected no empty line under the heading in:\n${bare}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A return to a Step says so under its heading, and a first visit says so too.
 *
 * A Host holds one thread, so the block of a return is the only place the panel
 * can state that a Step visited earlier still holds its exchanges, and how many
 * a reopened Step would replay (ADR 0053). The line is the block's one part that
 * depends on the reading rather than on the Tour: everything after it stays the
 * author's, unchanged.
 */
test("a block says whether it is a first visit, and what a return would find", async () => {
  const root = workspace();
  try {
    const first = await stepBlock(root, ARCHITECTURE, 1);
    assert.ok(
      first.includes("## 2 / 3 — The reader\n\nFirst visit.\n\n"),
      `Expected a first visit stated under the heading in:\n${first}`
    );

    const returnee = await stepBlock(root, ARCHITECTURE, 1, undefined, {
      visited: true,
      completed: 1
    });
    assert.ok(
      returnee.includes("## 2 / 3 — The reader\n\nBack on this Step — 1 completed exchange.\n\n"),
      `Expected the return and its one exchange in:\n${returnee}`
    );

    const three = await stepBlock(root, ARCHITECTURE, 1, undefined, {
      visited: true,
      completed: 3
    });
    assert.ok(
      three.includes("Back on this Step — 3 completed exchanges."),
      `Expected the plural in:\n${three}`
    );

    const interrupted = await stepBlock(root, ARCHITECTURE, 1, undefined, {
      visited: true,
      completed: 0
    });
    assert.ok(
      interrupted.includes("Back on this Step — no completed exchange."),
      `Expected a visited Step with nothing settled to say so in:\n${interrupted}`
    );

    // The visit line is the only difference: the heading, the description and
    // the rule are the Tour's, whatever the reading did.
    const withoutVisit = (block: string): string =>
      block.replace(/^(## [^\n]+\n\n)[^\n]+\n\n/, "$1");
    assert.equal(
      withoutVisit(returnee),
      withoutVisit(first),
      "the reading changes the visit line and nothing else"
    );
    assert.ok(!returnee.includes("Welcome."), "a block never reprints an exchange");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * The Step Diff Link heads the block (spec #428, ticket #433).
 *
 * A Step that comments a change opens with a link naming the file and the two
 * commits the Tour compares, before the title moves nothing else. Both sides of
 * that comparison are snapshots of the Tour's commits, materialised under the
 * workspace's Git directory, so a modified worktree cannot change what the
 * reader is shown.
 */
function changesWorkspace() {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-step-link-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 1;\nconst beta = 2;\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const baseRef = git("rev-parse", "HEAD");
  writeFileSync(
    path.join(root, "src", "example.ts"),
    "const alpha = 1;\nconst beta = 22;\nconst gamma = 3;\n"
  );
  git("add", "-A");
  git("commit", "-qm", "arrival");
  const ref = git("rev-parse", "HEAD");
  mkdirSync(path.join(root, ".tours"), { recursive: true });
  return { root, baseRef, ref };
}

test("a Step that comments a change opens with a link naming the file and both commits", async () => {
  const { root, baseRef, ref } = changesWorkspace();
  try {
    const tour: CodeTour = {
      id: "file:///" + path.join(root, ".tours", "changes.tour"),
      title: "Changes",
      baseRef,
      ref,
      steps: [
        {
          title: "The rule",
          description: "The rule gained a third line.",
          file: "src/example.ts",
          display: "diff",
          line: 3
        }
      ]
    };
    const block = await stepBlockWithDiffLink(root, tour, 0);
    const lines = block.split("\n");

    // The link is the first thing the reader reads, and it names the file and
    // the two commits being compared.
    assert.match(
      lines[0],
      new RegExp(
        "^\\[Step Diff Link — src/example\\.ts: base `" + baseRef.slice(0, 7) +
          "` → arrival `" + ref.slice(0, 7) + "`\\]\\("
      ),
      `Expected the Step Diff Link to head the block in:\n${block}`
    );

    // It is a real link, addressed at the arrival snapshot the Tour declares,
    // read back the way the agent panel's file handler decodes it (ticket #448):
    // the file scheme removed, the remainder percent-decoded, and drive or UNC
    // forms restored under the Host's path semantics.
    const target = lines[0].slice(lines[0].indexOf("](") + 2, -1);
    const arrivalPath = hostFileTargetPath(target);
    // The mirror this pair of commits derives, on its arrival side: a link
    // that opened another pair, or the base side, would hand the reader a
    // version of the file the Step never comments. The decoded path is in
    // URL-path form on every platform, so the tail compares with its
    // separators normalised; a short name or a case difference can only ever
    // sit in the root, which this tail does not contain.
    assert.ok(
      arrivalPath.endsWith(
        baseRef.slice(0, 7) + ".." + ref.slice(0, 7) + "/arrival/src/example.ts"
      ),
      `Expected this pair's arrival side in: ${arrivalPath}`
    );
    assert.equal(
      readFileSync(arrivalPath, "utf8"),
      "const alpha = 1;\nconst beta = 22;\nconst gamma = 3;\n",
      "the link opens the commit's bytes, never the worktree's"
    );

    // The one action that opens the native diff a click cannot: stated with
    // the Tour's own workspace-relative path and the Step's displayed position.
    const nativeDiff = lines[1];
    assert.match(
      nativeDiff,
      /^Native diff: `codetour --internal-open-step-diff \.tours\/changes\.tour 1`$/,
      `Expected the native-diff command in:\n${block}`
    );

    // What the block prints has to run as printed: a reader stands at the
    // workspace root and copies these words, with no workspace argument behind
    // them. Running the printed words is the assertion that catches the two
    // drifting apart again — a third argument added to the text, or a command
    // that only opens a diff when one is passed (ADR 0048).
    const printedWords = nativeDiff.slice(nativeDiff.indexOf("`") + 1, -1).split(" ");
    assert.equal(
      printedWords.length,
      4,
      `Expected the printed command to take two arguments and no workspace: ${nativeDiff}`
    );
    // The line names a Tour file, so the workspace holds the Tour the block was
    // built from: the words are run against the Step the reader was reading.
    writeFileSync(
      path.join(root, ".tours", "changes.tour"),
      JSON.stringify({ title: tour.title, baseRef: tour.baseRef, ref: tour.ref, steps: tour.steps })
    );
    const fromRoot = process.cwd();
    const launched: string[][] = [];
    process.chdir(root);
    try {
      await runInternalOpenStepDiff(printedWords.slice(2), {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      });
    } finally {
      process.chdir(fromRoot);
    }

    // The command and the block agree about the pair compared (ADR 0048): the
    // link opens the arrival side of the mirror this pair of commits derives,
    // and the launch puts that very file on the right, at the Step's line.
    // Both are read in the one canonical form — the file system's own answer —
    // because macOS reports this temporary directory as `/var/...` and Git as
    // `/private/var/...`, and a Windows short name would spell it differently
    // again.
    assert.equal(launched.length, 1, "the command the block prints launches one diff");
    const [ , , , baseArgument, arrivalArgument ] = launched[0];
    const physicalArrival = canonicalWorkspacePath(arrivalPath);
    assert.equal(
      arrivalArgument,
      physicalArrival + ":3",
      "the command opens the file the link names, at the Step's line"
    );
    assert.equal(
      baseArgument,
      physicalArrival.replace(
        path.sep + "arrival" + path.sep,
        path.sep + "base" + path.sep
      ),
      "and puts the base side of that same mirror on the left"
    );

    // Nothing else moved: the heading carrying the position and the title, the
    // description, then the rule follow, in that order, exactly as they read
    // without a link.
    const heading = block.indexOf("## 1 / 1 — The rule");
    assert.ok(heading > 0, `Expected the Step's heading after the link in:\n${block}`);
    assert.ok(
      block.endsWith("The rule gained a third line.\n\n---"),
      `Expected the description then the rule at the tail in:\n${block}`
    );
    assert.equal(
      await stepBlockWithDiffLink(root, tour, 0),
      block,
      "the same Step reads the same block on every click"
    );
    assert.equal(
      block.slice(heading),
      await stepBlock(root, tour, 0),
      "the link is inserted in front, and changes nothing behind it"
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a comparison that cannot be resolved says so at the head, and shows no path", async () => {
  const { root, ref } = changesWorkspace();
  try {
    const tour: CodeTour = {
      id: "file:///" + path.join(root, ".tours", "changes.tour"),
      title: "Changes",
      baseRef: "0123456789012345678901234567890123456789",
      ref,
      steps: [{ title: "The rule", description: "A change.", file: "src/example.ts", display: "diff" }]
    };
    const block = await stepBlockWithDiffLink(root, tour, 0);
    const first = block.split("\n")[0];
    assert.match(first, /^Step Diff Link — The comparison of src\/example\.ts between /);
    assert.match(first, /0123456789012345678901234567890123456789/);
    assert.ok(!first.includes("]("), "an unavailable comparison opens no Markdown link");
    assert.ok(!first.includes(root), "and shows no path of this machine");

    // And the command refuses the same comparison, with the sentence the block
    // states: the two renderings of the pair cannot drift (ADR 0048).
    const tourFile = path.join(root, ".tours", "changes.tour");
    writeFileSync(
      tourFile,
      JSON.stringify({ title: tour.title, baseRef: tour.baseRef, ref: tour.ref, steps: tour.steps })
    );
    const fromRoot = process.cwd();
    let refusal: Error | undefined;
    process.chdir(root);
    try {
      await runInternalOpenStepDiff([ path.relative(root, tourFile), "1" ], {
        zedAvailable: async () => true,
        execution: { spawn: async () => { throw new Error("nothing opens an unavailable comparison"); } }
      });
    } catch (error) {
      refusal = error as Error;
    } finally {
      process.chdir(fromRoot);
    }
    assert.ok(refusal, "the command refuses the comparison the block calls unavailable");
    assert.ok(
      first.includes(refusal.message),
      `Expected the block's head to state the command's refusal in:\n${first}`
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Tour Discovery can reach a directory outside the workspace — a
 * `codetour.customTourDirectory` holding a `..` — and such a Tour file has no
 * workspace-relative spelling. A bare file name would be worse than no command:
 * it resolves against the reader's shell, where a same-named Tour at the root
 * would be opened in its place. So the line states why it names no command.
 */
test("a Tour filed outside the workspace states why no command is named", async () => {
  const { root, baseRef, ref } = changesWorkspace();
  const outside = mkdtempSync(path.join(os.tmpdir(), "codetour-step-link-outside-"));
  try {
    const tour: CodeTour = {
      id: "file:///" + path.join(outside, ".tours", "changes.tour"),
      title: "Changes",
      baseRef,
      ref,
      steps: [
        { title: "The rule", description: "A change.", file: "src/example.ts", display: "diff", line: 3 }
      ]
    };
    const block = await stepBlockWithDiffLink(root, tour, 0);
    const lines = block.split("\n");

    // The comparison itself is still the one the Tour declares, so the link
    // opens it; only the command a reader cannot run is left unstated.
    assert.match(lines[0], /^\[Step Diff Link — src\/example\.ts: base `/, block);
    assert.match(lines[1], /^Native diff: not stated — /, block);
    assert.ok(
      !lines[1].includes("changes.tour"),
      `Expected no Tour name the reader's shell would resolve elsewhere in: ${lines[1]}`
    );
  } finally {
    rmSync(outside, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("a Step that comments no change opens with no link at all", async () => {
  const root = workspace();
  try {
    assert.ok(!(await stepBlockWithDiffLink(root, ARCHITECTURE, 1)).includes("Step Diff Link"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A side Git confirms absent from its commit is a creation or a deletion, and
 * the link says which one it is rather than opening another version in its
 * place (spec #446, ADR 0043): the empty side is named in the link's label,
 * and the click opens the side that exists — the arrival side of a creation,
 * the base side of a deletion.
 */
test("a creation or a deletion names its empty side in the link", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-step-link-absent-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "src", "added.ts"), "const gone = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const baseRef = git("rev-parse", "HEAD");
    writeFileSync(path.join(root, "src", "created.ts"), "export const created = true;\n");
    rmSync(path.join(root, "src", "added.ts"));
    git("add", "-A");
    git("commit", "-qm", "arrival");
    const ref = git("rev-parse", "HEAD");
    const tour: CodeTour = {
      id: "file:///" + path.join(root, ".tours", "changes.tour"),
      title: "Changes",
      baseRef,
      ref,
      steps: [
        { title: "The creation", description: "A file appears.", file: "src/created.ts", display: "diff" },
        { title: "The deletion", description: "A file leaves.", file: "src/added.ts", display: "diff" }
      ]
    };

    // A creation: the base side is empty and named, and the click opens the
    // arrival side — the file the Step comments. The target is read back the
    // way the agent panel's file handler decodes it (ticket #448), so the decoded
    // path is in URL-path form on every platform.
    const creation = (await stepBlockWithDiffLink(root, tour, 0)).split("\n")[0];
    assert.match(creation, / — created in the arrival commit\]\(file:\/\//);
    const createdTarget = hostFileTargetPath(creation.slice(creation.indexOf("](") + 2, -1));
    assert.ok(createdTarget.endsWith("arrival/src/created.ts"));
    assert.equal(readFileSync(createdTarget, "utf8"), "export const created = true;\n");
    const createdBase = createdTarget.replace("/arrival/", "/base/");
    assert.equal(readFileSync(createdBase, "utf8"), "", "the absent base side is an empty document");

    // A deletion: the arrival side is empty and named, and the click opens the
    // base side — the last version that existed, never a substitute.
    const deletion = (await stepBlockWithDiffLink(root, tour, 1)).split("\n")[0];
    assert.match(deletion, / — absent from the arrival commit\]\(file:\/\//);
    const deletedTarget = hostFileTargetPath(deletion.slice(deletion.indexOf("](") + 2, -1));
    assert.ok(deletedTarget.endsWith("base/src/added.ts"));
    assert.equal(readFileSync(deletedTarget, "utf8"), "const gone = 1;\n");
    const deletedArrival = deletedTarget.replace("/base/", "/arrival/");
    assert.equal(readFileSync(deletedArrival, "utf8"), "", "the absent arrival side is an empty document");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
