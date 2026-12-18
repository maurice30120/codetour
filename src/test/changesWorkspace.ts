import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * A real Git repository with a base commit and an arrival commit `arrive`
 * makes, for the tests that read a comparison's two sides back from the
 * mirror. One fixture, shared by the block's own tests and the Host ACP
 * tests, so the repository every comparison test walks is written once.
 *
 * The base commit holds the given files — by default the two-line
 * `src/example.ts` — `arrive` changes the worktree (and may use the passed
 * `git` for renames and removals), and the arrival commit captures whatever
 * it left. When `steps` is given, a Changes Tour over the pair is written to
 * `.tours/changes.tour`, which is what the façade's discovery reads; without
 * it the caller builds its Tour in memory.
 */

/** The Git of the fixture's repository, run in its root. */
export type FixtureGit = (...args: string[]) => string;

export interface ChangesWorkspace {
  /** The repository's root, as mkdtemp spelled it. */
  readonly root: string;
  /** The base commit's SHA. */
  readonly baseRef: string;
  /** The arrival commit's SHA. */
  readonly ref: string;
  /** Git run in the repository's root. */
  readonly git: FixtureGit;
}

const DEFAULT_BASE_FILES: Record<string, string> = {
  "src/example.ts": "const alpha = 1;\nconst beta = 2;\n"
};

export function changesWorkspace(
  arrive: (root: string, git: FixtureGit) => void,
  steps?: unknown[],
  baseFiles: Record<string, string> = DEFAULT_BASE_FILES
): ChangesWorkspace {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-changes-"));
  const git: FixtureGit = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  for (const [file, content] of Object.entries(baseFiles)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  git("add", "-A");
  git("commit", "-qm", "base");
  const baseRef = git("rev-parse", "HEAD");
  arrive(root, git);
  git("add", "-A");
  git("commit", "-qm", "arrival");
  const ref = git("rev-parse", "HEAD");
  mkdirSync(path.join(root, ".tours"), { recursive: true });
  if (steps) {
    writeFileSync(
      path.join(root, ".tours", "changes.tour"),
      JSON.stringify({ title: "Changes", baseRef, ref, steps })
    );
  }
  return { root, baseRef, ref, git };
}

/**
 * The modify arrival — the example's second line changes — and the two-Step
 * Changes Tour over it that the Host ACP tests open on: an opening Step that
 * compares nothing, then the Step that comments the change.
 */
export function modifiedChangesWorkspace(): ChangesWorkspace {
  return changesWorkspace(
    root => writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 1;\nconst beta = 22;\n"),
    [
      { title: "Introduction", description: "What this Tour covers." },
      { title: "The rule", description: "The rule changed.", file: "src/example.ts", display: "diff", line: 2 }
    ]
  );
}
