import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  comparisonPaths,
  comparisonUnavailable,
  stepContextUnifiedDiff,
  type StepContextComparison,
  type StepContextDiffSide
} from "../core/stepContextDiff";
import type { CodeTour, CodeTourStep } from "../store";
import {
  classifyStepContextTarget,
  type StepContextTargetContent,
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
  diagnostic?: string;
  // The comparison a diff step declares, with the commits and paths it
  // displays and sends — set whether the diff resolved or not, so the agent
  // always learns which comparison was missing.
  comparison?: StepContextComparison;
  // The reader-side note of an action only VS Code can run, shown instead of
  // any code: the terminal ignores that target, it never substitutes one.
  note?: string;
  // The Code Provenance of the displayed text; the label belongs to #390.
  provenance?: "embedded content";
}

const COMMIT_SHA = /^[a-f0-9]{40}$/;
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

function regularFileAtCommit(root: string, ref: string, file: string): boolean {
  // git ls-tree is authoritative for whether the snapshot exists and is a
  // regular file. A missing path must not be confused with a missing commit.
  const rows = git(root, ["ls-tree", ref, "--", file]);
  return /^(100644|100755) blob /m.test(rows);
}

function verifyCommit(root: string, ref: string): void {
  // An object Git cannot read is no more a commit than a malformed id: both
  // leave the comparison unavailable rather than fabricating a side.
  let kind = "";
  if (COMMIT_SHA.test(ref)) {
    try {
      kind = git(root, ["cat-file", "-t", ref]).trim();
    } catch {
      kind = "";
    }
  }
  if (kind !== "commit") {
    throw new Error("Invalid persisted Git commit " + ref + ".");
  }
}

/**
 * The comparison a diff step declares, or undefined for a step that displays
 * no pending comparison of its own (embedded content, a URI, no file).
 */
function comparisonOf(tour: CodeTour, step: CodeTourStep): StepContextComparison | undefined {
  if (step.display !== "diff" || !step.file || step.uri || step.contents !== undefined) {
    return undefined;
  }
  return {
    baseFile: step.baseFile || step.file,
    baseRef: tour.baseRef ?? "",
    file: step.file,
    ref: tour.ref ?? ""
  };
}

/**
 * The complete unified diff of the comparison a diff step displays, or the
 * notice that it is unavailable. A file missing from the arrival commit is a
 * deletion and one missing from the base commit a creation, but only once
 * Git has confirmed the absence: a failed read is never either, and another
 * version of the code is never substituted (ADR 0043).
 */
function resolveDiff(root: string, tour: CodeTour, step: CodeTourStep): ReadonlyStepContext | undefined {
  const comparison = comparisonOf(tour, step);
  if (!comparison) return undefined;
  try {
    if (!comparison.baseRef || !comparison.ref) {
      throw new Error("the tour declares no base and arrival commit.");
    }
    verifyCommit(root, comparison.baseRef);
    verifyCommit(root, comparison.ref);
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
    return {
      kind: "diff",
      label: comparisonPaths(comparison) +
        " (" + comparison.baseRef + " ↔ " + comparison.ref + ")",
      text: stepContextUnifiedDiff(
        comparison,
        basePresent ? sideAt(root, comparison.baseRef, base) : { present: false },
        headPresent ? sideAt(root, comparison.ref, head) : { present: false }
      ),
      comparison
    };
  } catch (error) {
    return {
      kind: "unavailable",
      label: comparisonPaths(comparison),
      diagnostic: comparisonUnavailable(comparison, messageOf(error)),
      comparison
    };
  }
}

function sideAt(root: string, ref: string, file: string): StepContextDiffSide {
  return { present: true, text: git(root, ["show", ref + ":" + file]) };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

function contextForCode(source: string, step: CodeTourStep): string {
  const lines = source.split(/\r?\n/);
  if (!lines.length) return source;
  let line = step.line;
  if (step.selection) line = step.selection.start.line;
  if (line === undefined && step.pattern) {
    try {
      const match = new RegExp(step.pattern, "m").exec(source);
      if (match) line = source.slice(0, match.index).split("\n").length;
    } catch {
      // Keep the file readable even with an invalid or unmatched pattern.
    }
  }
  if (line === undefined) return source;
  const start = Math.max(0, line - 1 - CONTEXT_LINES);
  const end = Math.min(lines.length,
    (step.selection ? step.selection.end.line : line) + CONTEXT_LINES);
  return lines.slice(start, end)
    .map((text, index) => String(start + index + 1).padStart(5, " ") + "  " + text)
    .join("\n");
}

/**
 * The one resolution both the reader's display and its Step Context use. The
 * classification of the target — a readable file, binary, too large, absent,
 * a directory, a VS Code-only action, or no target at all — is the shared
 * one of ADR 0043; this module only reads what the terminal displays.
 */
export function resolveReadonlyStepContext(
  root: string,
  tour: CodeTour,
  step: CodeTourStep
): ReadonlyStepContext {
  const diff = resolveDiff(root, tour, step);
  if (diff) return diff;
  const file = step.contents === undefined ? targetPath(root, step) : undefined;
  if (file) {
    let content: StepContextTargetContent | undefined;
    try {
      content = targetContent(root, tour, step, file);
    } catch (error) {
      return { kind: "unavailable", label: step.file || step.uri,
        diagnostic: "File unavailable: " + (error instanceof Error ? error.message : String(error)) };
    }
    return toReadonlyStepContext(step, classifyStepContextTarget(step, content));
  }
  return toReadonlyStepContext(step, classifyStepContextTarget(step));
}

/**
 * The content of a file target: the live worktree file, or the persisted
 * snapshot when the Tour reads a reference other than HEAD. The size is
 * probed before the content, so a target over the shared limit is never read.
 */
function targetContent(
  root: string,
  tour: CodeTour,
  step: CodeTourStep,
  file: string
): StepContextTargetContent {
  // The editor uses the live worktree for HEAD/current branch and a Git
  // document for a reference that resolves to a different commit.
  if (tour.ref && tour.ref !== "HEAD" && step.display !== "diff") {
    const ref = git(root, ["rev-parse", "--verify", "--end-of-options", tour.ref + "^{commit}"]).trim();
    const head = git(root, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
    if (ref !== head) {
      const relative = path.relative(root, file).replace(/\\/g, "/");
      if (!relative || relative.startsWith("../") || path.isAbsolute(relative)) {
        throw new Error("Referenced file is outside the Git worktree");
      }
      if (!regularFileAtCommit(root, ref, relative)) throw new Error("File missing from referenced Git snapshot");
      const object = ref + ":" + relative;
      return {
        byteLength: () => {
          try {
            return Number(git(root, ["cat-file", "-s", object]).trim());
          } catch {
            return undefined;
          }
        },
        read: () => {
          try {
            return git(root, ["show", object]);
          } catch {
            return undefined;
          }
        }
      };
    }
  }
  return {
    byteLength: () => {
      try {
        return statSync(file).size;
      } catch {
        return undefined;
      }
    },
    read: () => {
      try {
        return readFileSync(file);
      } catch {
        return undefined;
      }
    }
  };
}

/** The reader's context for one shared classification: nothing is added. */
function toReadonlyStepContext(
  step: CodeTourStep,
  resolution: StepContextTargetResolution
): ReadonlyStepContext {
  switch (resolution.kind) {
    case "code":
      return {
        kind: "code",
        label: resolution.label,
        text: contextForCode(resolution.text ?? "", step),
        source: resolution.text,
        ...(resolution.provenance ? { provenance: resolution.provenance } : {})
      };
    case "directory":
      return { kind: "directory", label: resolution.label };
    case "binary":
    case "too-large":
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
