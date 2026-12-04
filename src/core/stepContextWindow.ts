/**
 * The Step Context Window: the one construction of the code a Tour Step
 * Conversation sends to the agent (ADR 0043).
 *
 * Every reading surface — the VS Code panel, the terminal reader and the local
 * web reader of ADR 0044 — displays its own text and delegates the window to
 * this module, so no host can build a different context for the same step. The
 * host supplies the text it displays: the unsaved buffer in VS Code, the Git
 * snapshot served by the CLI's shared resolver in the terminal and on the page,
 * or the embedded content.
 *
 * The window is one hundred lines centred on the Tour Anchor, with the lines
 * missing at one edge of the file carried to the other. A file without an
 * anchor, a file shorter than the window, and an explicit selection larger
 * than the window are sent whole. Every line is numbered with its 1-based
 * line number, under a `path:start-end` header that carries the file's total
 * line count. A resolution that had to degrade — an invalid or unmatched
 * anchor pattern, an ambiguous one, a line or selection out of bounds — still
 * sends code and reports what happened in a diagnostic, which the reader
 * displays and the prompt carries to the agent. Size is never reduced
 * silently, and no other version of the code is ever substituted.
 *
 * Size and the window. The ceiling measures what a Step Context transmits —
 * the numbered window, the complete diff of a comparison, or a file short
 * enough to travel as it is — and never the file that holds the anchor. A file
 * of any size therefore yields the hundred lines around its anchor: the
 * ceiling never rejects a whole file before windowing, and never caps the
 * window's line count, since an explicit selection larger than the window is
 * sent whole. What remains is the real limit of the chain a context travels
 * through, one prompt block and one model's context: a window or a diff over
 * the ceiling is reported with an explicit diagnostic and nothing of it is
 * sent, never a truncated excerpt of it.
 */

/** The number of lines a Step Context Window spans, when the file allows it. */
export const CONTEXT_WINDOW_LINES = 100;

/**
 * The largest Step Context a reader displays and sends, in bytes.
 *
 * It stands for the chain a Step Context travels through — one ACP prompt
 * block, one model's context — and is applied to the text that travels, not to
 * the target it was read from. A window or a diff at or over this size is
 * reported, never truncated and never replaced by an excerpt.
 */
export const STEP_CONTEXT_MAX_BYTES = 4 * 1024 * 1024;

/** What a Step Context transmits for a displayed source, or why it cannot. */
export type StepContextCode =
  | { kind: "code"; text: string; diagnostic?: string }
  | { kind: "too-large"; diagnostic: string };

/** An explicit selection of the displayed file, 1-based and inclusive. */
export interface StepContextSelection {
  start: { line: number };
  end: { line: number };
}

/**
 * The Tour Anchor a step declares: a single line, an explicit selection that
 * wins over the line, or a pattern used when the step declares neither. A
 * `CodeTourStep` satisfies this shape, so a host passes the step it displays
 * without restating its anchors.
 */
export interface StepContextAnchors {
  line?: number;
  selection?: StepContextSelection;
  pattern?: string;
}

/**
 * What the host displays for the step: the anchors the Tour declares, the
 * whole displayed source, the path it shows, and the file's total line count.
 */
export interface StepContextWindowInput {
  /** The displayed path; absent for embedded content without a declared file. */
  path?: string;
  /** The whole displayed source text, unsaved edits included. */
  source: string;
  /** The file's total line count, as the reader displays it; counted when absent. */
  lineCount?: number;
  /** The step's declared anchors; absent for a step that declares none. */
  anchors?: StepContextAnchors;
}

/** The code to send for a step, and what had to degrade to send it. */
export interface StepContextWindow {
  /** The numbered lines under their header: what the agent receives. */
  text: string;
  /** The degraded resolution the reader displays and the prompt reports. */
  diagnostic?: string;
}

/**
 * Count a final newline as a terminator. Keep the final empty editor line
 * when an explicit line or selection points to it.
 */
export function sourceLineCount(source: string, anchors?: StepContextAnchors): number {
  const lines = source.split(/\r?\n/);
  const end = anchors?.selection?.end.line ?? anchors?.line;
  return lines.length > 1 && lines[lines.length - 1] === "" && end !== lines.length
    ? lines.length - 1
    : lines.length;
}

interface AnchorRange {
  /** First displayed line, 1-based. */
  start: number;
  /** Last displayed line, 1-based and inclusive. */
  end: number;
}

interface ResolvedAnchor {
  range?: AnchorRange;
  diagnostic?: string;
}

export function stepContextWindow(
  input: StepContextWindowInput
): StepContextWindow {
  const total = Math.max(input.lineCount ?? sourceLineCount(input.source, input.anchors), 0);
  const lines = input.source.split(/\r?\n/).slice(0, total);
  const anchor = resolveStepAnchor(input.source, input.anchors, total);
  const range = anchor.range
    ? windowAround(anchor.range.start, anchor.range.end, total)
    : { start: 1, end: total };
  return {
    text: render(lines, range.start, range.end, total, input.path),
    diagnostic: anchor.diagnostic
  };
}

/**
 * The code a Step Context carries for the source its host displays: the
 * Context Window of the whole displayed text around the anchors the Step
 * declares, measured against the ceiling as what is transmitted. A window over
 * the ceiling is reported and none of it is sent.
 *
 * This is the host's one call: the terminal reader and the VS Code panel hand
 * over the text they display and receive the exact bytes the agent receives,
 * under the same diagnostic the reader shows (ADR 0043).
 */
export function stepSourceCode(input: StepContextWindowInput): StepContextCode {
  const window = stepContextWindow(input);
  const tooLarge = stepContextSizeDiagnostic(window.text);
  if (tooLarge) return { kind: "too-large", diagnostic: tooLarge };
  return {
    kind: "code",
    text: window.text,
    ...(window.diagnostic ? { diagnostic: window.diagnostic } : {})
  };
}

/** The diagnostic of a transmitted text over the ceiling, or undefined. */
export function stepContextSizeDiagnostic(text: string): string | undefined {
  const byteLength = new TextEncoder().encode(text).length;
  return byteLength > STEP_CONTEXT_MAX_BYTES
    ? `context too large: ${byteLength} bytes, the limit is ${STEP_CONTEXT_MAX_BYTES}`
    : undefined;
}

/** The anchor a host's step declares, resolved against the displayed file. */
export function resolveStepAnchor(
  source: string,
  anchors: StepContextAnchors | undefined,
  total = sourceLineCount(source, anchors)
): ResolvedAnchor {
  if (anchors?.selection) {
    return resolveSelection(anchors.selection, total);
  }
  if (anchors?.line !== undefined) {
    return resolveLine(anchors.line, total);
  }
  if (anchors?.pattern !== undefined) {
    return resolvePattern(anchors.pattern, source, total);
  }
  return {};
}

function resolveSelection(
  selection: StepContextSelection,
  total: number
): ResolvedAnchor {
  const start = clampLine(selection.start.line, total);
  const end = Math.max(clampLine(selection.end.line, total), start);
  if (start !== selection.start.line || end !== selection.end.line) {
    return {
      range: { start, end },
      diagnostic: `The selected lines ${selection.start.line}-${selection.end.line} ` +
        `extend outside the file's ${total} lines; lines ${start}-${end} are used.`
    };
  }
  return { range: { start, end } };
}

function resolveLine(line: number, total: number): ResolvedAnchor {
  const resolved = clampLine(line, total);
  if (resolved === line) {
    return { range: { start: resolved, end: resolved } };
  }
  return {
    range: { start: resolved, end: resolved },
    diagnostic: line < 1
      ? `The anchor line ${line} is before the file's first line; line 1 is used.`
      : `The anchor line ${line} is beyond the file's ${total} lines; line ${total} is used.`
  };
}

function resolvePattern(
  pattern: string,
  source: string,
  total: number
): ResolvedAnchor {
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, "gm");
  } catch {
    return { diagnostic: "The anchor pattern is invalid; the whole file is sent." };
  }
  let line = 1;
  let nextNewline = source.indexOf("\n");
  let matchedLines = 0;
  let lastMatchedLine = 0;
  let firstLine: number | undefined;
  let match = regex.exec(source);
  while (match) {
    while (nextNewline !== -1 && nextNewline < match.index) {
      line++;
      nextNewline = source.indexOf("\n", nextNewline + 1);
    }
    if (line !== lastMatchedLine) {
      matchedLines++;
      lastMatchedLine = line;
    }
    firstLine ??= line;
    // A zero-length match would otherwise never advance the scan.
    if (match[0] === "") regex.lastIndex += 1;
    match = regex.exec(source);
  }
  if (firstLine === undefined) {
    return { diagnostic: "The anchor was not found; the whole file is sent." };
  }
  const anchorLine = clampLine(firstLine, total);
  return {
    range: { start: anchorLine, end: anchorLine },
    diagnostic: matchedLines > 1
      ? `The anchor pattern matches ${matchedLines} lines; ` +
        `the first match (line ${firstLine}) is used.`
      : undefined
  };
}

/** Clamps a declared 1-based line into the displayed file. */
function clampLine(line: number, total: number): number {
  return Math.min(Math.max(line, 1), Math.max(total, 1));
}

/**
 * The lines to send around an anchor: a hundred centred on it, the shortfall
 * carried to the other edge when the file ends first. A span as large as the
 * window is sent whole.
 */
function windowAround(
  start: number,
  end: number,
  total: number
): { start: number; end: number } {
  const span = end - start + 1;
  if (span >= CONTEXT_WINDOW_LINES) {
    return { start, end };
  }
  const extra = CONTEXT_WINDOW_LINES - span;
  const before = Math.ceil(extra / 2);
  let windowStart = start - before;
  let windowEnd = end + extra - before;
  if (windowStart < 1) {
    windowEnd += 1 - windowStart;
    windowStart = 1;
  }
  if (windowEnd > total) {
    windowStart -= windowEnd - total;
    windowEnd = total;
  }
  return { start: Math.max(windowStart, 1), end: windowEnd };
}

/** The header and the numbered window the agent receives. */
function render(
  lines: readonly string[],
  start: number,
  end: number,
  total: number,
  path: string | undefined
): string {
  const header = `${path ? path + ":" : ""}${start}-${end} ` +
    `(total ${total} line${total === 1 ? "" : "s"})`;
  const rows = [header];
  for (let line = start; line <= end && line <= lines.length; line++) {
    rows.push(`${String(line).padStart(5, " ")}  ${lines[line - 1]}`);
  }
  return rows.join("\n");
}
