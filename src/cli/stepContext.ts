import { messageOf, type ComparisonIdentity } from "codetour-agent-management";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  comparisonPaths,
  comparisonUnavailable,
  declaredComparison,
  stepContextUnifiedDiff,
  type StepContextDiffSide
} from "../core/stepContextDiff";
import {
  CODE_TOUR_ARTIFACT_DIRECTORY, codeUnavailable, COMMIT_SHA, comparisonProvenance,
  displayedCodeProvenance, type FrozenTourRefs, type TourWorkspaceState
} from "../core/codeProvenance";
import type { CodeTour, CodeTourStep } from "../store";
import {
  resolveStepAnchor, sourceLineCount, stepContextSizeDiagnostic, stepSourceCode
} from "../core/stepContextWindow";
import {
  classifyStepContextTarget,
  type StepContextTargetContent,
  requireStepText,
  type StepContextTargetResolution
} from "../core/stepContextTarget";

export interface ReadonlyStepContext {
  kind: "none" | "code" | "diff" | "directory" | "unavailable";
  label?: string;
  // The text the reader renders: numbered and narrowed to the display, or
  // the complete unified diff of a comparison.
  text?: string;
  // The whole displayed source, when there is one: the Step Context Window
  // a question is built from never depends on the display's narrowing.
  source?: string;
  anchorLine?: number;
  diagnostic?: string;
  // The comparison a diff step declares, with the commits and paths it
  // displays and sends — set whether the diff resolved or not, so the agent
  // always learns which comparison was missing.
  comparison?: ComparisonIdentity;
  // The reader-side note of an action only VS Code can run, shown instead of
  // any code: the terminal ignores that target, it never substitutes one.
  note?: string;
  // The Code Provenance of the displayed text; the label belongs to #390.
  provenance?: string;
  readFile?: (absolutePath: string) => Promise<string>;
}

/**
 * The state of the Tour Workspace, as the Code Provenance derivation reads it:
 * staged, unstaged and untracked changes make the worktree a local state Git
 * cannot reproduce. CodeTour's own artifacts under `.tours/` are not the user's
 * code, so a workspace that only generated Tours stays clean — the one rule
 * the three readers share (ticket #407). A directory Git cannot answer for is
 * never claimed to be modified.
 */
export function tourWorkspaceState(root: string): TourWorkspaceState {
  try {
    const status = git(root, [
      "status", "--porcelain=v1", "--untracked-files=normal", "--", ".",
      `:(exclude)${CODE_TOUR_ARTIFACT_DIRECTORY}`
    ]);
    return { localChanges: status.trim().length > 0 };
  } catch {
    return {};
  }
}

/**
 * The Code Provenance of a Tour whose displayed Step carries no code of its
 * own: the Tour's frozen refs, or the state of its Tour Workspace. The terminal
 * reader and the web server share it, so neither builds the label itself.
 */
export function tourCodeProvenance(
  root: string,
  tour: CodeTour,
  refs: FrozenTourRefs = freezeReadonlyTourRefs(root, tour)
): string {
  return displayedCodeProvenance(tourWorkspaceState(root), { refs });
}

/**
 * The Code Provenance a reader shows for one resolved Step: the label the
 * shared resolution carries, and the Tour's own version when the Step displays
 * no code at all.
 */
export function stepCodeProvenance(
  root: string,
  tour: CodeTour,
  refs: FrozenTourRefs | undefined,
  context: ReadonlyStepContext
): string {
  return context.provenance ?? tourCodeProvenance(root, tour, refs);
}

const CONTEXT_LINES = 5;

function git(root: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 20 * 1024 * 1024
  });
}

function worktreePath(root: string, file: string): string {
  return path.resolve(root, file);
}

function gitPath(root: string, file: string): string {
  return path.relative(root, worktreePath(root, file)).replace(/\\/g, "/");
}

/**
 * Whether a commit holds `file` as a regular file — Git's own answer, which
 * the display, the diff and the Step Diff Link's snapshot all read, so a
 * missing path is never confused with a missing commit.
 */
export function regularFileAtCommit(root: string, ref: string, file: string): boolean {
  // git ls-tree is authoritative for whether the snapshot exists and is a
  // regular file. A missing path must not be confused with a missing commit.
  const rows = git(root, ["--literal-pathspecs", "ls-tree", ref, "--", file]);
  return /^(100644|100755) blob /m.test(rows);
}

export function freezeReadonlyTourRefs(root: string, tour: CodeTour): FrozenTourRefs {
  const resolve = (ref: string) => {
    try {
      return git(root, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]).trim();
    } catch {
      return undefined;
    }
  };
  const declaredRef = tour.ref && tour.ref !== "HEAD" ? tour.ref : undefined;
  const ref = declaredRef ? resolve(declaredRef) : undefined;
  const baseRef = tour.baseRef ? resolve(tour.baseRef) : undefined;
  return {
    ref, baseRef,
    unavailableRef: ref ? undefined : declaredRef,
    unavailableBaseRef: baseRef ? undefined : tour.baseRef
  };
}

/**
 * The comparison a diff step declares, or undefined for a step that displays
 * no pending comparison of its own (embedded content, a URI, no file).
 *
 * The Step Diff Link asks this too, so a Step that displays a comparison and a
 * Step that offers a link to it can never disagree about which one it is.
 */
export function declaredStepComparison(
  tour: CodeTour,
  step: CodeTourStep
): ComparisonIdentity | undefined {
  if (step.display !== "diff" || !step.file || step.uri || step.contents !== undefined) {
    return undefined;
  }
  return declaredComparison(tour, { file: step.file, baseFile: step.baseFile });
}

/**
 * What a Step's declared comparison amounts to once the Tour's refs are frozen:
 * nothing to compare, a comparison whose commit cannot be read, or the pair
 * about to be compared.
 */
export type StepComparison =
  | { readonly kind: "none" }
  | {
      /** The comparison the Tour declares, which is the one the sentence names. */
      readonly comparison: ComparisonIdentity;
      readonly kind: "unavailable";
      /** Which commit could not be read, and never a substituted version. */
      readonly message: string;
    }
  | { readonly kind: "ready"; readonly comparison: ComparisonIdentity };

/**
 * Reads a Step's comparison the one way every surface reads it.
 *
 * The Step Diff Link that heads a block, the command that opens the native
 * diff, and a diff Step's own context all decide the same two things from the
 * same facts: whether the Step compares anything at all, and — the Tour's refs
 * being frozen — whether both commits could be read. ADR 0048 requires the
 * block and the command to agree about the pair compared, so the sequence lives
 * here once and each caller keeps only its own way of saying what it found: the
 * block states it at the head of the Step, the command throws.
 *
 * The refs are asked for only by a Step that compares something, so a Step that
 * declares no comparison costs no Git call and no file read.
 */
export function resolveStepComparison(
  tour: CodeTour,
  step: CodeTourStep,
  /** The frozen refs to read the comparison at, when it declares one. */
  frozenRefs: () => FrozenTourRefs
): StepComparison {
  const declared = declaredStepComparison(tour, step);
  if (!declared) return { kind: "none" };
  const refs = frozenRefs();
  const inaccessible = refs.unavailableBaseRef || refs.unavailableRef;
  if (inaccessible) {
    return {
      kind: "unavailable",
      comparison: declared,
      message: "Invalid persisted Git commit " + inaccessible + "."
    };
  }
  return {
    kind: "ready",
    comparison: { ...declared, baseRef: refs.baseRef ?? "", ref: refs.ref ?? "" }
  };
}

/**
 * The complete unified diff of the comparison a diff step displays, or the
 * notice that it is unavailable. A file missing from the arrival commit is a
 * deletion and one missing from the base commit a creation, but only once
 * Git has confirmed the absence: a failed read is never either, and another
 * version of the code is never substituted (ADR 0043).
 */
function resolveDiff(root: string, tour: CodeTour, step: CodeTourStep, refs: FrozenTourRefs): ReadonlyStepContext | undefined {
  const read = resolveStepComparison(tour, step, () => refs);
  if (read.kind === "none") return undefined;
  const comparison = read.comparison;
  try {
    if (!comparison.baseRef || !comparison.ref) {
      throw new Error("the tour declares no base and arrival commit.");
    }
    if (read.kind === "unavailable") throw new Error(read.message);
    const head = gitPath(root, comparison.file);
    const base = gitPath(root, comparison.baseFile);
    // ls-tree answers for the tree it walked: a missing path is an absence,
    // an unreadable tree throws and stays an unavailable comparison.
    const headPresent = regularFileAtCommit(root, comparison.ref, head);
    const basePresent = regularFileAtCommit(root, comparison.baseRef, base);
    if (step.baseFile && !basePresent) {
      throw new Error("the declared base file " + comparison.baseFile +
        " is not in " + comparison.baseRef + ".");
    }
    if (!basePresent && !headPresent) {
      throw new Error("neither " + comparison.baseFile + " in " + comparison.baseRef +
        " nor " + comparison.file + " in " + comparison.ref + " is a file.");
    }
    const text = stepContextUnifiedDiff(
      comparison,
      basePresent ? sideAt(root, comparison.baseRef, base) : { present: false },
      headPresent ? sideAt(root, comparison.ref, head) : { present: false }
    );
    requireStepText(comparison.file, { read: () => text });
    // The complete diff is what the agent receives: over the ceiling it is
    // reported like any other size failure, never cut into hunks it does
    // not hold (ADR 0043).
    const tooLarge = stepContextSizeDiagnostic(text);
    if (tooLarge) throw new Error(tooLarge);
    return {
      kind: "diff",
      provenance: comparisonProvenance(comparison.baseRef, comparison.ref),
      label: comparisonPaths(comparison) +
        " (" + comparison.baseRef + " ↔ " + comparison.ref + ")",
      text,
      comparison
    };
  } catch (error) {
    return {
      kind: "unavailable",
      provenance: codeUnavailable(refs.unavailableBaseRef || refs.unavailableRef),
      label: comparisonPaths(comparison),
      diagnostic: comparisonUnavailable(comparison, messageOf(error)),
      comparison
    };
  }
}

function sideAt(root: string, ref: string, file: string): StepContextDiffSide {
  return { present: true, text: requireStepText(file, snapshotContent(root, ref, file)) };
}

function targetPath(root: string, step: CodeTourStep): string | undefined {
  if (step.file) return worktreePath(root, step.file);
  if (step.uri) {
    try {
      const uri = new URL(step.uri);
      return uri.protocol === "file:" ? fileURLToPath(uri) : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function contextForCode(source: string, step: CodeTourStep) {
  const total = sourceLineCount(source, step);
  const { range, diagnostic } = resolveStepAnchor(source, step, total);
  if (!range) return { text: source, diagnostic };

  const start = Math.max(0, range.start - 1 - CONTEXT_LINES);
  const end = Math.min(total, range.end + CONTEXT_LINES);
  const text = source.split(/\r?\n/).slice(start, end)
    .map((line, index) => String(start + index + 1).padStart(5, " ") + "  " + line)
    .join("\n");
  return { text, anchorLine: range.start, diagnostic };
}

/**
 * The one resolution both the reader's display and its Step Context use. The
 * classification of the target — a readable file, binary, absent, a directory,
 * a VS Code-only action, or no target at all — is the shared one of ADR 0043,
 * and the Context Window it produces is measured against the ceiling on what
 * is transmitted, never against the size of the file; this module only reads
 * what the terminal displays.
 */
export function resolveReadonlyStepContext(
  root: string,
  tour: CodeTour,
  step: CodeTourStep,
  refs = freezeReadonlyTourRefs(root, tour)
): ReadonlyStepContext {
  const readingTour = {
    ...tour,
    ref: refs.ref ?? refs.unavailableRef,
    baseRef: refs.baseRef ?? refs.unavailableBaseRef
  };
  const diff = resolveDiff(root, readingTour, step, refs);
  const file = step.contents === undefined ? targetPath(root, step) : undefined;
  const snapshot = step.display === "diff" && !diff ? undefined : refs.ref;
  const inaccessible = diff ? refs.unavailableRef || refs.unavailableBaseRef
    : step.display === "diff" ? undefined : refs.unavailableRef;
  let context: ReadonlyStepContext;
  if (diff) {
    context = diff;
  } else {
    try {
      if (file && inaccessible) throw new Error(codeUnavailable(inaccessible));
      const content = file && (snapshot
        ? snapshotContent(root, snapshot, gitPath(root, file))
        : currentFileContent(file));
      context = toReadonlyStepContext(step, classifyStepContextTarget(step, content || undefined));
    } catch (error) {
      context = { kind: "unavailable", label: step.file || step.uri, diagnostic: messageOf(error) };
    }
  }
  if (context.kind !== "code" && context.kind !== "diff" && context.kind !== "unavailable") {
    // A step with no code target displays no code: it carries no provenance
    // and no file view, and the reader falls back to the Tour's own.
    return context;
  }
  const provenance = context.kind === "unavailable"
    ? context.provenance ?? codeUnavailable(inaccessible)
    : context.provenance ?? displayedCodeProvenance(tourWorkspaceState(root), {
        embedded: step.contents !== undefined, snapshotRef: snapshot, refs
      });
  return {
    ...context,
    provenance,
    readFile: async target => {
      if (inaccessible || context.kind === "unavailable" && diff) {
        throw new Error(context.diagnostic ?? provenance);
      }
      if (file === target && (context.kind === "code" || context.kind === "unavailable")) {
        if (context.kind === "code" && context.source !== undefined) return context.source;
        throw new Error(context.diagnostic ?? provenance);
      }
      const relative = gitPath(root, target);
      if (!relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) {
        throw new Error("File is outside the workspace.");
      }
      if (snapshot) return requireStepText(relative, snapshotContent(root, snapshot, relative));
      const actual = realpathSync(target);
      const actualRelative = path.relative(realpathSync(root), actual);
      if (actualRelative === ".." || actualRelative.startsWith(".." + path.sep) || path.isAbsolute(actualRelative)) {
        throw new Error("File is outside the workspace.");
      }
      return requireStepText(relative, currentFileContent(actual));
    }
  };
}

/**
 * One file as a commit holds it, byte for byte.
 *
 * The bytes are read with no encoding applied: a binary side has to survive,
 * which is why a file mirror takes this rather than `sideAt`'s decoded text.
 */
export function snapshotContent(root: string, ref: string, file: string): StepContextTargetContent {
  if (!COMMIT_SHA.test(ref) || !file || file === ".." || file.startsWith("../") ||
      path.isAbsolute(file) || !regularFileAtCommit(root, ref, file)) {
    throw new Error("File missing from referenced Git snapshot");
  }
  const object = ref + ":" + file;
  return {
    byteLength: () => Number(git(root, ["cat-file", "-s", object]).trim()),
    read: () => execFileSync("git", ["show", object], {
      cwd: root, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 20 * 1024 * 1024
    })
  };
}

function currentFileContent(file: string): StepContextTargetContent {
  return {
    byteLength: () => {
      try {
        const stat = statSync(file);
        return stat.isFile() ? stat.size : undefined;
      } catch {
        return undefined;
      }
    },
    read: () => readFileSync(file)
  };
}

/** The reader's context for one shared classification: nothing is added. */
function toReadonlyStepContext(
  step: CodeTourStep,
  resolution: StepContextTargetResolution
): ReadonlyStepContext {
  switch (resolution.kind) {
    case "code": {
      // The whole displayed text yields the Context Window the agent
      // receives; only a window the transport cannot carry is refused, and
      // the reader then shows the diagnostic instead of the code (#388).
      const source = resolution.text ?? "";
      const code = stepSourceCode({ path: resolution.label, source, anchors: step });
      if (code.kind === "too-large") {
        return { kind: "unavailable", label: resolution.label, diagnostic: code.diagnostic };
      }
      return {
        kind: "code",
        label: resolution.label,
        ...contextForCode(source, step),
        source
      };
    }
    case "directory":
      return { kind: "directory", label: resolution.label };
    case "binary":
    case "missing":
      return {
        kind: "unavailable",
        label: resolution.label,
        diagnostic: resolution.diagnostic
      };
    default:
      return {
        kind: "none",
        ...(resolution.label ? { label: resolution.label } : {}),
        ...(resolution.note ? { note: resolution.note } : {})
      };
  }
}
