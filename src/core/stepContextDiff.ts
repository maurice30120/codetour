/**
 * The complete unified diff of a Tour Step's comparison: the one
 * construction of a diff Step Context, displayed and sent by every reader
 * (ADR 0043).
 *
 * A step that displays a comparison carries its whole unified diff — every
 * hunk, the paths it compares, the commits it compares them at and the
 * rename the Tour declares through `baseFile` — instead of two whole files,
 * and the Context Window never cuts it. A created file is a diff whose every
 * line is an addition, a deleted file one whose every line is a deletion;
 * each side's absence is decided by the host's Git backend before it gets
 * here, so a side reported absent was confirmed missing, never merely
 * unreadable. When the comparison cannot be resolved at all, the hosts show
 * and send the same unavailable notice, built by `comparisonUnavailable`.
 *
 * What a comparison names is derived here too: the four facts a Tour declares
 * are read once, so no host can invent a base file or a ref of its own.
 */

import { sameComparisonPath, type ComparisonIdentity } from "codetour-agent-management";

/**
 * One side of a comparison, as its commit holds it: the exact snapshot the
 * reader displays, or the confirmed absence of the file at that commit.
 */
export type StepContextDiffSide =
  | { present: true; text: string }
  | { present: false };

/** The context lines a hunk keeps around its changes. */
export const DIFF_CONTEXT_LINES = 3;

/**
 * The four facts of a comparison, as the Tour declares them: the base side's
 * file and commit, and the arrival side's. A Step that declares no `baseFile`
 * compares the arrival file with itself, and a Tour that declares no ref
 * carries the empty string the readers refuse rather than a version nobody
 * named.
 *
 * The derivation is one, here, so the VS Code panel and the CLI cannot
 * disagree on what a Step compares. Each caller keeps its own guard: VS Code
 * asks only for a diff Step that has a file, the CLI checks the Step's shape
 * before it asks.
 */
export function declaredComparison(
  tour: { ref?: string; baseRef?: string },
  step: { file: string; baseFile?: string }
): ComparisonIdentity {
  return {
    baseFile: step.baseFile || step.file,
    baseRef: tour.baseRef ?? "",
    file: step.file,
    ref: tour.ref ?? ""
  };
}

/**
 * The complete unified diff of the comparison: the file headers with their
 * commits' paths, the declared rename, and every hunk of the change.
 */
export function stepContextUnifiedDiff(
  comparison: ComparisonIdentity,
  base: StepContextDiffSide,
  head: StepContextDiffSide
): string {
  // Two spellings of one path are not a rename: the comparison is decided in
  // the canonical form, so a Windows-authored separator spelling cannot paint
  // a rename the Tour never declared (ticket #448).
  const renamed = !sameComparisonPath(comparison.baseFile, comparison.file);
  const rows = [`diff --git a/${comparison.baseFile} b/${comparison.file}`];
  if (renamed) {
    rows.push(`rename from ${comparison.baseFile}`, `rename to ${comparison.file}`);
  }
  rows.push(
    base.present ? `--- a/${comparison.baseFile}` : "--- /dev/null",
    head.present ? `+++ b/${comparison.file}` : "+++ /dev/null"
  );
  const before = base.present ? splitSource(base.text) : emptySource();
  const after = head.present ? splitSource(head.text) : emptySource();
  const changes = changesBetween(before.lines, after.lines);
  rows.push(...hunkRows(changes, before, after));
  return rows.join("\n");
}

/** `src/old.ts → src/new.ts`, or the single path of an unrenamed comparison. */
export function comparisonPaths(comparison: ComparisonIdentity): string {
  return sameComparisonPath(comparison.baseFile, comparison.file)
    ? comparison.file
    : comparison.baseFile + " → " + comparison.file;
}

/**
 * What a reader displays and the agent receives when a step's comparison
 * cannot be resolved: the paths and commits it would have compared, and the
 * reason it could not. The reader never substitutes another version instead.
 */
export function comparisonUnavailable(
  comparison: ComparisonIdentity,
  reason: string
): string {
  return `The comparison of ${comparisonPaths(comparison)} between ` +
    `${comparison.baseRef || "no base commit"} and ` +
    `${comparison.ref || "no arrival commit"} is unavailable: ${reason}`;
}

interface Source {
  lines: string[];
  /** False when the source's last line has no trailing newline. */
  finalNewline: boolean;
}

interface Change {
  type: "context" | "remove" | "add";
  text: string;
}

function emptySource(): Source {
  return { lines: [], finalNewline: true };
}

function splitSource(text: string): Source {
  if (text === "") return emptySource();
  const lines = text.split("\n");
  const finalNewline = lines[lines.length - 1] === "";
  if (finalNewline) lines.pop();
  return { lines, finalNewline };
}

/** The changes turning the base lines into the arrival lines, in order. */
function changesBetween(before: string[], after: string[]): Change[] {
  let prefix = 0;
  while (
    prefix < before.length &&
    prefix < after.length &&
    before[prefix] === after[prefix]
  ) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }
  const context = (text: string): Change => ({ type: "context", text });
  return [
    ...before.slice(0, prefix).map(context),
    ...changedBlock(
      before.slice(prefix, before.length - suffix),
      after.slice(prefix, after.length - suffix)
    ),
    ...before.slice(before.length - suffix).map(context)
  ];
}

/**
 * The line matching budget of one changed block. A block can only grow past
 * it when the two sides share almost no line: it is then reported as one
 * replacement — every base line removed, every arrival line added — which is
 * a complete diff, never a truncated one.
 */
const MAX_DIFF_CELLS = 4_000_000;

function changedBlock(before: string[], after: string[]): Change[] {
  if (!before.length) return after.map(text => ({ type: "add", text }));
  if (!after.length) return before.map(text => ({ type: "remove", text }));
  if ((before.length + 1) * (after.length + 1) > MAX_DIFF_CELLS) {
    return [
      ...before.map(text => ({ type: "remove" as const, text })),
      ...after.map(text => ({ type: "add" as const, text }))
    ];
  }
  const width = after.length + 1;
  const common = new Int32Array((before.length + 1) * width);
  for (let row = before.length - 1; row >= 0; row--) {
    for (let column = after.length - 1; column >= 0; column--) {
      common[row * width + column] =
        before[row] === after[column]
          ? common[(row + 1) * width + column + 1] + 1
          : Math.max(
            common[(row + 1) * width + column],
            common[row * width + column + 1]
          );
    }
  }
  const changes: Change[] = [];
  let row = 0;
  let column = 0;
  while (row < before.length && column < after.length) {
    if (before[row] === after[column]) {
      changes.push({ type: "context", text: before[row] });
      row++;
      column++;
    } else if (
      common[(row + 1) * width + column] >= common[row * width + column + 1]
    ) {
      changes.push({ type: "remove", text: before[row] });
      row++;
    } else {
      changes.push({ type: "add", text: after[column] });
      column++;
    }
  }
  while (row < before.length) {
    changes.push({ type: "remove", text: before[row] });
    row++;
  }
  while (column < after.length) {
    changes.push({ type: "add", text: after[column] });
    column++;
  }
  return changes;
}

interface HunkRange {
  /** First change of the hunk, context included. */
  start: number;
  /** One past the last change of the hunk, context included. */
  end: number;
}

/**
 * The hunks of a change list: every run of changes with its context lines,
 * runs separated by no more than two context spans merged into one hunk — so
 * no line of the file is ever reported twice or omitted.
 */
function hunkRanges(changes: Change[]): HunkRange[] {
  const ranges: HunkRange[] = [];
  let index = 0;
  while (index < changes.length) {
    while (index < changes.length && changes[index].type === "context") index++;
    if (index >= changes.length) break;
    const start = Math.max(0, index - DIFF_CONTEXT_LINES);
    let end = index;
    for (;;) {
      while (end < changes.length && changes[end].type !== "context") end++;
      let next = end;
      while (next < changes.length && changes[next].type === "context") next++;
      if (next >= changes.length || next - end > 2 * DIFF_CONTEXT_LINES) break;
      end = next;
    }
    const stop = Math.min(changes.length, end + DIFF_CONTEXT_LINES);
    ranges.push({ start, end: stop });
    index = stop;
  }
  return ranges;
}

function hunkRows(changes: Change[], before: Source, after: Source): string[] {
  const baseBefore = new Int32Array(changes.length + 1);
  const headBefore = new Int32Array(changes.length + 1);
  for (let index = 0; index < changes.length; index++) {
    baseBefore[index + 1] = baseBefore[index] + (changes[index].type === "add" ? 0 : 1);
    headBefore[index + 1] = headBefore[index] + (changes[index].type === "remove" ? 0 : 1);
  }
  const rows: string[] = [];
  for (const range of hunkRanges(changes)) {
    const baseCount = baseBefore[range.end] - baseBefore[range.start];
    const headCount = headBefore[range.end] - headBefore[range.start];
    const baseStart = baseCount ? baseBefore[range.start] + 1 : baseBefore[range.start];
    const headStart = headCount ? headBefore[range.start] + 1 : headBefore[range.start];
    rows.push(`@@ -${rangeOf(baseStart, baseCount)} +${rangeOf(headStart, headCount)} @@`);
    for (let index = range.start; index < range.end; index++) {
      const change = changes[index];
      if (change.type === "context") {
        rows.push(" " + change.text);
      } else if (change.type === "remove") {
        rows.push("-" + change.text);
        if (!before.finalNewline && baseBefore[index] === before.lines.length - 1) {
          rows.push("\\ No newline at end of file");
        }
      } else {
        rows.push("+" + change.text);
        if (!after.finalNewline && headBefore[index] === after.lines.length - 1) {
          rows.push("\\ No newline at end of file");
        }
      }
    }
  }
  return rows;
}

function rangeOf(start: number, count: number): string {
  return count === 1 ? String(start) : `${start},${count}`;
}
