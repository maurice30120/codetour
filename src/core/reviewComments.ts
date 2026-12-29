/**
 * The Core retention of review comments (ticket #469, spec #457).
 *
 * A review comment is a reader's annotation attached to the target a Tour Step
 * displays — a code location, or the comparison a diff Step shows — and this
 * store is the one place every reader creates and rereads them through. The
 * retention lives on disk, under each Tour Workspace's own storage path, so a
 * comment survives the reopening of the reader that wrote it: a fresh store
 * over the same workspace rereads exactly what the previous one wrote.
 *
 * Workspaces are isolated by construction. The store canonicalizes the
 * workspace root (ADR 0037) before asking where its comments live, so two
 * spellings of one workspace share one store while two workspaces — identical
 * Tour ids included — never mix their comments.
 *
 * A comment that cannot attach to a real target is refused rather than stored
 * loosely: the body must say something, the Tour and Step identities must be
 * well-formed, a file target must stay inside the workspace, a line range must
 * be sane, and a comparison must name the two commits it compares. An
 * unreadable store is reported, never silently emptied or overwritten, so a
 * damaged file cannot destroy the comments it holds.
 *
 * The module is vscode-free and git-free like every Core module: where a
 * workspace's comments live is injected (`storagePath`), and the readers wire
 * it to their own location rule.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { ComparisonIdentity } from "codetour-agent-management";
import { COMMIT_SHA } from "./codeProvenance";
import { canonicalWorkspacePath } from "./workspacePath";

/** The target a review comment annotates, as the reading displayed it. */
export interface ReviewCommentTarget {
  /** The identity of the Tour the comment belongs to. */
  readonly tourId: string;
  /** The position of the Tour Step the comment annotates. */
  readonly stepIndex: number;
  /** The workspace-relative path of the displayed target, when there is one. */
  readonly file?: string;
  /** The 1-based line inside the displayed target the comment annotates. */
  readonly line?: number;
  /** The inclusive end of an annotated line range; requires `line`. */
  readonly endLine?: number;
  /** The comparison a diff Step displays, with the commits and paths it reads. */
  readonly comparison?: ComparisonIdentity;
}

/** One retained review comment. */
export interface ReviewComment {
  readonly id: string;
  readonly target: ReviewCommentTarget;
  readonly body: string;
  /** The ISO 8601 UTC instant the comment was created. */
  readonly createdAt: string;
}

export interface ReviewCommentStoreOptions {
  /**
   * Where one workspace's comments live, given its canonical root (ADR 0037).
   * The readers inject their own location rule; the store never decides it.
   */
  readonly storagePath: (workspace: string) => string;
  /** Fresh comment identities. */
  readonly newId?: () => string;
  /** The current instant as an ISO 8601 UTC string. */
  readonly now?: () => string;
}

/** The on-disk shape of one workspace's review comments. */
interface ReviewCommentDocument {
  readonly version: 1;
  readonly comments: ReviewComment[];
}

/** The refusal an unreadable store earns, naming the file it refused. */
function unreadableStore(file: string, reason: string): Error {
  return new Error(`The review comments store at ${file} is unreadable (${reason}); refusing to guess or overwrite it.`);
}

/**
 * Whether a declared target path stays inside the workspace: relative, with no
 * parent segment. Git paths are POSIX-separated on every platform, so both
 * separator spellings are checked against escape rather than trusted. Any
 * drive-qualified spelling is refused, including a drive-relative `C:file`.
 */
function isWorkspaceRelative(file: string): boolean {
  if (file.length === 0) return false;
  const normalized = file.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized) || normalized.startsWith("//")) {
    return false;
  }
  return !normalized.split("/").some(segment => segment === "..");
}

/** The validated target of a comment, or the refusal an unattachable one earns. */
function validateTarget(target: ReviewCommentTarget): ReviewCommentTarget {
  if (typeof target.tourId !== "string" || target.tourId.trim().length === 0) {
    throw new Error("A review comment needs the identity of the Tour it annotates.");
  }
  if (!Number.isSafeInteger(target.stepIndex) || target.stepIndex < 0) {
    throw new Error("A review comment needs a non-negative integer Tour Step position.");
  }
  if (target.file !== undefined && !isWorkspaceRelative(target.file)) {
    throw new Error(`A review comment's file target must stay inside the workspace: ${target.file}`);
  }
  if (target.line !== undefined && (!Number.isSafeInteger(target.line) || target.line < 1)) {
    throw new Error("A review comment's line must be a positive integer.");
  }
  if (target.endLine !== undefined) {
    if (target.line === undefined) {
      throw new Error("A review comment's range end needs its start line.");
    }
    if (!Number.isSafeInteger(target.endLine) || target.endLine < target.line) {
      throw new Error("A review comment's range end must be an integer at or after its start line.");
    }
  }
  if (target.comparison !== undefined) {
    const comparison = target.comparison;
    if (!isWorkspaceRelative(comparison.baseFile) || !isWorkspaceRelative(comparison.file)) {
      throw new Error("A review comment's comparison paths must stay inside the workspace.");
    }
    if (!COMMIT_SHA.test(comparison.baseRef) || !COMMIT_SHA.test(comparison.ref)) {
      throw new Error("A review comment's comparison must name the two full commit SHAs it compares.");
    }
  }
  return {
    tourId: target.tourId,
    stepIndex: target.stepIndex,
    ...(target.file !== undefined ? { file: target.file } : {}),
    ...(target.line !== undefined ? { line: target.line } : {}),
    ...(target.endLine !== undefined ? { endLine: target.endLine } : {}),
    ...(target.comparison !== undefined ? { comparison: { ...target.comparison } } : {})
  };
}

/** Whether a parsed value holds the complete shape of one stored comment. */
function isStoredComment(value: unknown): value is ReviewComment {
  if (typeof value !== "object" || value === null) return false;
  const comment = value as Record<string, unknown>;
  const target = comment.target as Record<string, unknown> | undefined;
  if (
    typeof comment.id !== "string" ||
    comment.id.trim().length === 0 ||
    typeof comment.body !== "string" ||
    comment.body.trim().length === 0 ||
    typeof comment.createdAt !== "string" ||
    typeof target !== "object" ||
    target === null ||
    typeof target.tourId !== "string" ||
    typeof target.stepIndex !== "number"
  ) {
    return false;
  }
  const created = Date.parse(comment.createdAt);
  if (!Number.isFinite(created) || new Date(created).toISOString() !== comment.createdAt) {
    return false;
  }
  try {
    // A syntactically valid JSON document can still hold a target the writer
    // would have refused. Treat that as an unreadable store too, rather than
    // listing it or sending its absolute paths and invalid lines to an agent.
    validateTarget(target as unknown as ReviewCommentTarget);
    return true;
  } catch {
    return false;
  }
}

/**
 * The review comments of one Tour Workspace, retained on disk and reread on
 * every call: nothing lives in process memory, so reopening the reader — a
 * new store over the same workspace — finds exactly what was written.
 */
export class ReviewCommentStore {
  private readonly storagePath: (workspace: string) => string;
  private readonly newId: () => string;
  private readonly now: () => string;

  constructor(options: ReviewCommentStoreOptions) {
    this.storagePath = options.storagePath;
    this.newId = options.newId ?? randomUUID;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /**
   * The workspace's comments, oldest first, optionally narrowed to one Tour
   * Step's target: a filter never returns another Step's comments, even when
   * both annotate the same file.
   */
  list(workspace: string, filter?: { tourId: string; stepIndex: number }): ReviewComment[] {
    const comments = this.read(workspace).comments;
    if (!filter) return comments;
    return comments.filter(
      comment => comment.target.tourId === filter.tourId && comment.target.stepIndex === filter.stepIndex
    );
  }

  /** One comment by identity, or undefined when the workspace never held it. */
  get(workspace: string, id: string): ReviewComment | undefined {
    return this.read(workspace).comments.find(comment => comment.id === id);
  }

  /**
   * Creates one comment attached to its target and retains it. The write is
   * atomic — a temporary file renamed over the store — so an interrupted write
   * never leaves a torn document, and no fragment outlives the write.
   */
  add(workspace: string, input: { target: ReviewCommentTarget; body: string }): ReviewComment {
    const body = input.body.trim();
    if (body.length === 0) {
      throw new Error("A review comment needs a non-empty body.");
    }
    const target = validateTarget(input.target);
    const document = this.read(workspace);
    const comment: ReviewComment = { id: this.newId(), target, body, createdAt: this.now() };
    this.write(workspace, { version: 1, comments: [...document.comments, comment] });
    return comment;
  }

  /** The store file of a workspace, under its canonical spelling (ADR 0037). */
  private fileFor(workspace: string): string {
    return this.storagePath(canonicalWorkspacePath(workspace));
  }

  /**
   * The workspace's document, reread from disk. A missing file is an empty
   * store; an unreadable or malformed one is refused, never treated as empty.
   */
  private read(workspace: string): ReviewCommentDocument {
    const file = this.fileFor(workspace);
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, comments: [] };
      }
      throw unreadableStore(file, error instanceof Error ? error.message : String(error));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw unreadableStore(file, "not valid JSON");
    }
    const document = parsed as Partial<ReviewCommentDocument> | null;
    if (
      typeof document !== "object" ||
      document === null ||
      document.version !== 1 ||
      !Array.isArray(document.comments) ||
      !document.comments.every(isStoredComment)
    ) {
      throw unreadableStore(file, "unexpected document shape");
    }
    return { version: 1, comments: document.comments };
  }

  /** Writes the document atomically: a temporary sibling renamed over the store. */
  private write(workspace: string, document: ReviewCommentDocument): void {
    const file = this.fileFor(workspace);
    mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    writeFileSync(temporary, JSON.stringify(document, null, 2) + "\n", "utf8");
    renameSync(temporary, file);
  }
}
