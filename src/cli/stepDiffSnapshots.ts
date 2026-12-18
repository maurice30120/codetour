/**
 * The two sides of a Step's comparison, written where the reader's editor can
 * open them.
 *
 * A Step Diff Link compares the Tour's base and arrival commits, never the
 * moving worktree (ADR 0018), and the editor it opens in takes files: so each
 * side is read at its commit and written once, under the workspace's own Git
 * directory, in a mirror of the relative path, one directory per side, with the
 * same file name on both sides. The path is derived from the commit pair and
 * the relative path alone, so two clicks on one Step reach the same two files
 * instead of stacking copies. The bytes guarantee is compare-and-restore, not
 * immutability (spec #446): every materialisation — each block that carries the
 * link, each run of the opening command — reads the bytes on disk, compares
 * them to the commit's and restores them when they changed, whatever the mirror
 * holds and however the worktree has moved. The read-only permission is
 * re-applied as an extra protection, not a claim that an editor's buffer cannot
 * be modified.
 *
 * The tree lives under the Git directory rather than in the worktree so that
 * the mirror is never part of what `git status` sees and never a Tour artifact
 * the other surfaces have to learn about. It is scratch space, so it is purged
 * as a whole: at the start of a reading, when the Tour closes, and when the
 * process ends without closing — the three moments a leftover can survive
 * (ADR 0048). Each worktree of a repository has its own Git directory, so a
 * purge removes only what its own worktree wrote and never another worktree's
 * files.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { sameComparisonPath, type ComparisonIdentity } from "codetour-agent-management";
import { COMMIT_SHA } from "../core/codeProvenance";
import { comparisonUnavailable } from "../core/stepContextDiff";
import { regularFileAtCommit, snapshotContent } from "./stepContext";

/** The mirror's directory, relative to the workspace's Git directory. */
const SNAPSHOT_DIRECTORY = path.join("codetour", "diff");

/** The two sides as the editor opens them, and which of them its commit lacks. */
export interface MaterialisedStepDiff {
  readonly kind: "materialised";
  /** The absolute path of the base side, the left of the comparison. */
  readonly basePath: string;
  /** The absolute path of the arrival side, the right of the comparison. */
  readonly arrivalPath: string;
  /** True when Git confirmed the base commit does not hold the base file. */
  readonly baseAbsent: boolean;
  /** True when Git confirmed the arrival commit does not hold the file. */
  readonly arrivalAbsent: boolean;
}

/**
 * What one click can open: two files, or the sentence that says why it cannot
 * — never a substitute for a side (ADR 0043).
 */
export type StepDiffSnapshotPlan =
  | MaterialisedStepDiff
  | { readonly kind: "unavailable"; readonly message: string };

function git(root: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: root, encoding: "utf8", stdio: [ "ignore", "pipe", "pipe" ], maxBuffer: 20 * 1024 * 1024
  });
}

/**
 * The workspace's own Git directory, absolute.
 *
 * `rev-parse --git-dir` answers `.git` in an ordinary checkout and an absolute
 * path in a linked worktree; both are resolved against the workspace, so a
 * caller can place a file under it without knowing which it got. The *own*
 * directory is deliberate: two worktrees of one repository are two workspaces,
 * and each purges only what it wrote.
 */
export function workspaceGitDirectory(root: string): string {
  const reported = git(root, [ "rev-parse", "--git-dir" ]).trim();
  return path.resolve(root, reported);
}

/** The mirror's root for a workspace: `<gitdir>/codetour/diff`, absolute. */
export function stepDiffSnapshotDirectory(root: string): string {
  return path.join(workspaceGitDirectory(root), SNAPSHOT_DIRECTORY);
}

/**
 * Deletes every side this workspace materialised.
 *
 * One removal of the whole tree, not a remembered list of files: a process
 * killed between two writes leaves a partial mirror, and a purge that trusts a
 * list would leave it behind. A workspace that materialised nothing is not a
 * failure, so the purge is safe to run at every start.
 */
export function purgeStepDiffSnapshots(root: string): void {
  rmSync(stepDiffSnapshotDirectory(root), { recursive: true, force: true });
  materialised.delete(root);
  handedOff.delete(root);
}

/** The workspaces this process wrote a mirror for, purged if it never closes. */
const materialised = new Set<string>();
/** The workspaces whose mirror an editor is already reading. */
const handedOff = new Set<string>();
let exitPurgeInstalled = false;

/**
 * Says that an editor now holds this workspace's mirror.
 *
 * The measured reason it exists: the editor's CLI returns as soon as it has
 * handed the request over, and the editor reads the two files afterwards. A
 * purge at this process's exit would therefore delete the diff before it was
 * drawn, so a mirror that was handed off is left for the close or the next
 * start, and only a mirror nobody is reading is removed at exit.
 */
export function releaseStepDiffSnapshots(root: string): void {
  handedOff.add(root);
}

/**
 * Purges a workspace's mirror when this process ends.
 *
 * ACP makes `session/close` optional, and a Host may simply stop the process,
 * so the close is not the only moment a mirror can be orphaned: the exit hook
 * is what a Tour that ends abruptly leaves behind — nothing. It is installed
 * once, runs synchronously, and never throws into the exit path.
 */
function installExitPurge(): void {
  if (exitPurgeInstalled) return;
  exitPurgeInstalled = true;
  process.once("exit", () => {
    for (const root of [ ...materialised ]) {
      if (handedOff.has(root)) continue;
      try {
        rmSync(stepDiffSnapshotDirectory(root), { recursive: true, force: true });
      } catch {
        // The mirror is scratch space: an unremovable file must not turn an
        // exit into a failure, and the next start purges what is left.
      }
    }
    materialised.clear();
  });
}

/**
 * One side's bytes as its commit holds them.
 *
 * The content port is the shared one — no second reader of commit bytes — and
 * it is narrowed to the bytes a file mirror needs: a decode to text is exactly
 * what would corrupt a binary side, so a text answer is a failure here.
 */
function committedBytes(root: string, ref: string, file: string): () => Buffer {
  const content = snapshotContent(root, ref, file);
  return () => {
    const bytes = content.read();
    if (!bytes || typeof bytes === "string") {
      throw new Error("File missing from referenced Git snapshot");
    }
    return Buffer.from(bytes);
  };
}

/** The workspace-relative path Git knows, POSIX-separated, or a refusal. */
function mirrorPath(file: string): string {
  const relative = file.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!relative || path.posix.isAbsolute(relative) || relative === ".." ||
      relative.startsWith("../") || relative.split("/").includes("..")) {
    throw new Error("the path " + file + " is outside the workspace.");
  }
  return relative;
}

/**
 * Writes one side and answers its absolute path.
 *
 * An idempotent write: the path is derived from the commit pair and the path,
 * so a second click finds the file already there and leaves it alone. The bytes
 * are compared before anything is replaced, so an unchanged side keeps its
 * inode — and a path that holds something else, other bytes or a directory, is
 * rewritten rather than trusted. This compare-and-restore on every
 * materialisation is the bytes guarantee (spec #446); the read-only mode
 * re-applied below is an extra protection, not a promise that an editor's
 * buffer cannot be modified.
 */
function writeSide(root: string, relative: string, bytes: () => Buffer): string {
  const target = path.join(stepDiffSnapshotDirectory(root), relative);
  const directory = path.dirname(target);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const content = bytes();
  let current: Buffer | undefined;
  try {
    current = readFileSync(target);
  } catch {
    current = undefined;
  }
  if (!current || !current.equals(content)) {
    // Whatever the path holds — other bytes, a read-only file, a directory — it
    // is replaced rather than trusted, then the write permission is taken away
    // again.
    rmSync(target, { recursive: true, force: true });
    writeFileSync(target, content, { mode: 0o444 });
  }
  chmodSync(target, 0o444);
  return target;
}

/**
 * Materialises both sides of a comparison, or says why it cannot.
 *
 * The four facts are read from the comparison the Tour declares, so no caller
 * invents a file or a commit of its own. Both sides come from their commits and
 * are confirmed by Git before anything is written: a side Git reports absent is
 * a creation or a deletion and becomes an empty document — the reading ADR 0018
 * gives a diff Step — and the plan names which side it is, so the link can say
 * so out loud. A commit that cannot be read, a declared base file its commit
 * does not hold, and a comparison with neither side present are all
 * *unavailable*, with the sentence the other readers already show: a reader
 * must never be shown another version of the file (ADR 0043).
 */
export function materialiseStepDiff(
  root: string,
  comparison: ComparisonIdentity
): StepDiffSnapshotPlan {
  try {
    if (!COMMIT_SHA.test(comparison.baseRef) || !COMMIT_SHA.test(comparison.ref)) {
      throw new Error("the tour declares no base and arrival commit.");
    }
    const base = mirrorPath(comparison.baseFile);
    const arrival = mirrorPath(comparison.file);
    // ls-tree answers for the tree it walked: an unreadable commit throws here
    // and stays an unavailable comparison rather than an absent side.
    const basePresent = regularFileAtCommit(root, comparison.baseRef, base);
    const arrivalPresent = regularFileAtCommit(root, comparison.ref, arrival);
    // A rename is decided in the canonical form of the declared paths: two
    // spellings of one path (a Windows-authored separator spelling) must not
    // refuse the comparison as a base file its commit does not hold.
    if (!sameComparisonPath(comparison.baseFile, comparison.file) && !basePresent) {
      throw new Error("the declared base file " + comparison.baseFile +
        " is not in " + comparison.baseRef + ".");
    }
    if (!basePresent && !arrivalPresent) {
      throw new Error("neither " + comparison.baseFile + " in " + comparison.baseRef +
        " nor " + comparison.file + " in " + comparison.ref + " is a file.");
    }
    installExitPurge();
    const pair = comparison.baseRef.slice(0, 7) + ".." + comparison.ref.slice(0, 7);
    // The bytes come from the one reader of commit content every other surface
    // uses, and never through a UTF-8 decode: a binary side has to survive.
    const basePath = writeSide(
      root,
      path.join(pair, "base", base),
      basePresent ? committedBytes(root, comparison.baseRef, base) : () => Buffer.alloc(0)
    );
    const arrivalPath = writeSide(
      root,
      path.join(pair, "arrival", arrival),
      arrivalPresent ? committedBytes(root, comparison.ref, arrival) : () => Buffer.alloc(0)
    );
    materialised.add(root);
    return {
      kind: "materialised",
      basePath,
      arrivalPath,
      baseAbsent: !basePresent,
      arrivalAbsent: !arrivalPresent
    };
  } catch (error) {
    return {
      kind: "unavailable",
      message: comparisonUnavailable(comparison, (error as Error).message)
    };
  }
}
