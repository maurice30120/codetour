/**
 * The one classification of a Tour Step target, shared by every reader
 * (ADR 0043).
 *
 * A Step declares one target — a file, a non-file URI, a directory, a view,
 * commands, or embedded content. What the reader displays is what the Step
 * Context sends, so the decision to show a target, to ignore it outside VS
 * Code, or to report it instead of substituting another version of the code
 * is made once here and consumed by both hosts. Neither host re-decides a
 * case: the terminal reads the bytes it renders and hands them over, VS Code
 * hands over the buffer it displays.
 *
 * Nothing is ever truncated and nothing is ever replaced: a target that
 * cannot be shown — binary, too large, absent — comes back with a diagnostic
 * the reader displays and the prompt reports to the agent.
 */

/**
 * The largest Step Context a reader displays and sends, in bytes.
 *
 * The limit stands for the whole chain a target travels through: Git reads
 * blobs and diffs with a 20 MiB buffer, the ACP transport carries one prompt
 * block, and no model context accepts megabytes of code. A target at or over
 * this size is reported, never truncated and never replaced by an excerpt;
 * hosts probe the size before reading the whole target or diffing it.
 */
export const STEP_CONTEXT_MAX_BYTES = 4 * 1024 * 1024;

/** The diagnostic of a target that contains a NUL byte. */
export const BINARY_NOT_DISPLAYABLE = "binary file not displayable";

/** The diagnostic of a current file that is not there. */
export const FILE_NOT_FOUND = "file not found";

/** The reader-side note of an action only VS Code can run. */
export const VSCODE_ONLY_NOTE = "action available only in VS Code";

/** The declared target of a Tour Step, as the `.tour` schema stores it. */
export interface StepContextTargetStep {
  /** The tour-relative file the step opens. */
  file?: string;
  /** A URI to open instead of a file; only `file:` is a file outside VS Code. */
  uri?: string;
  /** The directory the step presents, with no code. */
  directory?: string;
  /** A VS Code view the step focuses, with no code. */
  view?: string;
  /** VS Code commands the step runs, with no code. */
  commands?: readonly string[];
  /** The content embedded in the Tour, displayed as the step's file. */
  contents?: string;
}

/**
 * What the host holds of a file target: the size it can probe without
 * loading the target, and the content it displays. VS Code hands over the
 * buffer of the visible editor; the terminal reads the file it renders.
 */
export interface StepContextTargetContent {
  /**
   * The target's size in bytes, probed without reading it. `undefined` when
   * the target is absent. When omitted, the size of the read content counts.
   */
  byteLength?(): number | undefined;
  /**
   * The whole displayed content: the decoded text, or the bytes the
   * classifier decodes as UTF-8. `undefined` when the target cannot be read.
   */
  read(): string | Uint8Array | undefined;
}

/** What a target displays, and what had to be reported instead. */
export interface StepContextTargetResolution {
  kind:
    | "code"
    | "binary"
    | "too-large"
    | "missing"
    | "directory"
    | "none"
    | "vscode-only";
  /** The path the reader shows for the target. */
  label?: string;
  /** The whole displayed text the Step Context Window is built from. */
  text?: string;
  /** What the reader displays and the prompt reports. */
  diagnostic?: string;
  /** The reader-side note for an action only VS Code can run. */
  note?: string;
  /** The Code Provenance of the text; the label itself belongs to #390. */
  provenance?: "embedded content";
}

/** The single classification of one Tour Step target. */
export function classifyStepContextTarget(
  step: StepContextTargetStep,
  content?: StepContextTargetContent
): StepContextTargetResolution {
  if (step.contents !== undefined) {
    const label = step.file || "Embedded content";
    const displayed = content?.read();
    const text = typeof displayed === "string"
      ? displayed
      : displayed === undefined
        ? step.contents
        : decodeUtf8(displayed);
    return classifyText(label, text, "embedded content");
  }
  if (step.directory) {
    return { kind: "directory", label: step.directory };
  }
  if (step.view !== undefined || step.commands !== undefined) {
    return { kind: "vscode-only", note: VSCODE_ONLY_NOTE };
  }
  if (step.file || step.uri) {
    const label = (step.file || step.uri)!;
    if (!content) {
      // A non-file URI is only an action when the host cannot display it:
      // VS Code opens it, every other reader shows the note (#388).
      if (step.uri !== undefined && !isFileUri(step.uri)) {
        return { kind: "vscode-only", label, note: VSCODE_ONLY_NOTE };
      }
      return { kind: "missing", label, diagnostic: FILE_NOT_FOUND };
    }
    // The size is decided before the content is read or diffed: a target
    // over the limit never loads. A host that cannot probe the size without
    // reading — VS Code already holds the displayed buffer — is classified
    // on the size of what it read.
    const byteLength = content.byteLength?.();
    if (content.byteLength && byteLength === undefined) {
      return { kind: "missing", label, diagnostic: FILE_NOT_FOUND };
    }
    if (byteLength !== undefined && byteLength > STEP_CONTEXT_MAX_BYTES) {
      return {
        kind: "too-large",
        label,
        diagnostic: `context too large: ${byteLength} bytes, ` +
          `the limit is ${STEP_CONTEXT_MAX_BYTES}`
      };
    }
    const displayed = content.read();
    if (displayed === undefined) {
      return { kind: "missing", label, diagnostic: FILE_NOT_FOUND };
    }
    return classifyText(
      label,
      typeof displayed === "string" ? displayed : decodeUtf8(displayed)
    );
  }
  return { kind: "none" };
}

export function requireStepText(file: string, content: StepContextTargetContent): string {
  const target = classifyStepContextTarget({ file }, content);
  if (target.text === undefined) throw new Error(target.diagnostic ?? FILE_NOT_FOUND);
  return target.text;
}

/** The size and shape decisions of an available text target. */
function classifyText(
  label: string,
  text: string,
  provenance?: "embedded content"
): StepContextTargetResolution {
  const byteLength = utf8ByteLength(text);
  if (byteLength > STEP_CONTEXT_MAX_BYTES) {
    return {
      kind: "too-large",
      label,
      diagnostic: `context too large: ${byteLength} bytes, ` +
        `the limit is ${STEP_CONTEXT_MAX_BYTES}`
    };
  }
  if (text.includes("\u0000")) {
    return { kind: "binary", label, diagnostic: BINARY_NOT_DISPLAYABLE };
  }
  return {
    kind: "code",
    label,
    text,
    ...(provenance ? { provenance } : {})
  };
}

/** Only a `file:` URI names a file a reader can read without VS Code. */
function isFileUri(uri: string): boolean {
  return uri.toLowerCase().startsWith("file:");
}

/**
 * UTF-8 only: invalid sequences decode to U+FFFD, the one replacement
 * character the reader displays and the sent text carries — both come from
 * this single decoding.
 */
function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}
