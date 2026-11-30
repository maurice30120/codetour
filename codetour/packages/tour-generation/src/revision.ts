import { createHash } from "crypto";
import { Stats, promises as fs } from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { validateCodetourTour } from "./codetour-schema";
import { createContext } from "./context";
import { failure, serializeTour, stepLimitWarnings } from "./creation";
import { normalizeSlashes } from "./git";
import { tourImageDirectoryName, validateImageDescriptions } from "./image-validation";
import { recordCreation } from "./journal";
import { validateMermaidDescriptions } from "./mermaid-validation";
import { OutputPathError, writeTourAtomic } from "./persistence";
import { StagedCommitAnchors, ValidatedProposal, stageCommitAnchors } from "./proposal-validation";
import { schemaIssues } from "./revalidation";
import {
  ChangesParams,
  CreationFailure,
  Issue,
  TourKind,
  TourStep,
  Warning,
  WorkspaceContext,
} from "./types";
import {
  isPlainObject,
  orientationStepWarnings,
  validateProjectParams,
  validateSteps,
} from "./validation";

// Tour Revision, free of any transport: the caller names the workspace and an
// existing Tour, hands over a partial Tour proposal, and gets the outcome as a
// value. Nothing here reads a command line or writes to a stream.
//
// A revision is a partial document: it describes only the title, the
// description and the step edits the user asked for, and everything it does not
// describe is preserved exactly as the current file holds it. The proposal is
// therefore merged over the raw Tour before validation, so a field this version
// does not know survives the write.
//
// Writing is guarded twice by one fingerprint: the preview (`dryRun`) reports
// the SHA-256 of the current file bytes, and a write requires that same value,
// re-read and compared immediately before the write. A Tour that changed in
// between is refused with STALE_TOUR and left untouched, because the approved
// preview no longer describes it.

/** The proposal fields a Tour Revision may describe; anything else is rejected. */
const PROPOSAL_FIELDS = ["title", "description", "updateSteps", "insertSteps", "removeSteps"] as const;

// The stored commit a Changes Tour is diffed against is used directly as a Git
// argument, so only a full commit SHA may reach Git: a free-form string could
// be parsed as an option.
const FULL_COMMIT_SHA = /^[0-9a-f]{40}$/;

export interface ReviseTourOptions {
  /** Workspace the revision runs in; the Tour file must stay inside it. */
  workspaceRoot: string;
  /**
   * The Tour to revise: a `file://` Tour id (as `--internal-list-tours`
   * returns it), or an absolute or workspace-relative `.tour` path.
   */
  tour: string;
  /** The partial Tour proposal, exactly as the caller received it: untrusted JSON. */
  proposal: unknown;
  /** Validate and report the revision without writing anything. */
  dryRun?: boolean;
  /**
   * SHA-256 of the exact file bytes the preview returned. Required unless
   * `dryRun`: a different value means the file changed since the preview.
   */
  fingerprint?: string;
}

/** A Tour revised on disk — or, in a dry run, the revision a write would apply. */
export interface RevisedTour {
  ok: true;
  dryRun: boolean;
  /** Absolute path of the Tour file that was written, or would be. */
  tourPath: string;
  title: string;
  stepCount: number;
  /** SHA-256 of the current file (dry run) or of the written file (write). */
  fingerprint: string;
  warnings: Warning[];
}

export type RevisionResult = RevisedTour | CreationFailure;

function isStepIndex(value: unknown, stepCount: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < stepCount;
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// The kind a Tour is reported as: a Tour attached to a commit is a Changes
// Tour, anything else a Project Tour.
function tourKind(tour: Record<string, unknown>): TourKind {
  return tour.ref !== undefined || tour.baseRef !== undefined ? "changes" : "project";
}

// Revise an existing Tour. The result is either the revised Tour or a refusal
// that names why nothing was written.
export async function reviseTour(options: ReviseTourOptions): Promise<RevisionResult> {
  // The requested workspace is the boundary the Tour file is confined to; an
  // unusable directory throws, exactly as the creation rules do.
  const ctx = createContext(options.workspaceRoot);
  const dryRun = options.dryRun === true;

  const located = await locateTour(ctx, options.tour);
  if (!located.ok) return located.rejection;
  const tourPath = located.path;

  const currentBytes = await fs.readFile(tourPath);
  const currentFingerprint = sha256(currentBytes);
  if (!dryRun && options.fingerprint !== currentFingerprint) {
    return failure(
      "STALE_TOUR",
      `The Tour file ${tourPath} does not match the fingerprint the preview returned. Read the Tour again and preview the revision once more.`
    );
  }

  const current = readCurrentTour(currentBytes.toString("utf8"));
  if (!current.ok) return current.rejection;

  const merged = mergeProposal(current.document, options.proposal);
  if (!merged.ok) return merged.rejection;

  const validated = await validateRevision(ctx, merged.tour, tourPath);
  if (!validated.ok) return validated.rejection;

  const { document, steps } = validated;
  // The schema validation guarantees a string title on the document that is
  // written.
  const title = document.title as string;
  const warnings = [...stepLimitWarnings(steps), ...orientationStepWarnings(steps)];
  const content = serializeTour(document);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      tourPath,
      title,
      stepCount: steps.length,
      fingerprint: currentFingerprint,
      warnings,
    };
  }

  // HEAD-like guard of a revision: the file must still be the one the preview
  // fingerprinted at the last moment before it is replaced.
  const bytesImmediatelyBeforePersistence = await fs.readFile(tourPath);
  if (sha256(bytesImmediatelyBeforePersistence) !== options.fingerprint) {
    return failure(
      "STALE_TOUR",
      `The Tour file ${tourPath} changed while the revision was being prepared; nothing was written. Read the Tour again and preview the revision once more.`
    );
  }
  const writeFailure = await persistTour(ctx, tourPath, content);
  if (writeFailure) return writeFailure;

  // The journal is observability: written once the Tour exists, and a journal
  // that cannot be written never turns a revision into a failure.
  await recordCreation({
    workspaceRoot: ctx.root,
    tourPath,
    tourTitle: title,
    kind: tourKind(document),
    action: "revised",
  });

  return {
    ok: true,
    dryRun: false,
    tourPath,
    title,
    stepCount: steps.length,
    fingerprint: sha256(content),
    warnings,
  };
}

// Resolve the requested Tour to the real path of a file inside the workspace. A
// `file://` id is the identity Tour discovery publishes; any other value is an
// absolute or workspace-relative path. Confinement compares real paths, so the
// workspace and the Tour may be named through the same symlinked directory and
// a link that leads out of the workspace is still refused.
async function locateTour(
  ctx: WorkspaceContext,
  requested: string
): Promise<{ ok: true; path: string } | { ok: false; rejection: CreationFailure }> {
  const target = requested.startsWith("file:")
    ? fileURLToPath(requested)
    : path.resolve(ctx.root, requested);
  let realPath: string;
  let stat: Stats;
  try {
    realPath = await fs.realpath(target);
    stat = await fs.stat(realPath);
  } catch {
    return { ok: false, rejection: failure("TOUR_NOT_FOUND", `No Tour file at ${target}.`) };
  }
  const relative = path.relative(ctx.realRoot, realPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return {
      ok: false,
      rejection: failure(
        "OUTPUT_PATH_ESCAPES_WORKSPACE",
        `${requested} resolves outside the workspace ${ctx.realRoot}.`
      ),
    };
  }
  if (!stat.isFile()) {
    return { ok: false, rejection: failure("TOUR_NOT_FOUND", `${target} is not a file.`) };
  }
  return { ok: true, path: realPath };
}

function readCurrentTour(
  text: string
): { ok: true; document: Record<string, unknown> } | { ok: false; rejection: CreationFailure } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      rejection: failure(
        "INVALID_TOUR",
        `The Tour file is not valid JSON: ${(error as Error).message}`
      ),
    };
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.steps)) {
    return {
      ok: false,
      rejection: failure(
        "INVALID_TOUR",
        "The Tour file is not a Tour document: it must be an object with a steps array."
      ),
    };
  }
  return { ok: true, document: parsed };
}

interface MergedTour {
  /** The current Tour with the proposed edits applied, before validation. */
  document: Record<string, unknown>;
  steps: unknown[];
  /**
   * The final step documents the proposal supplied, updated or inserted. The
   * other final steps are the very documents the current file holds, so a step
   * the user did not ask about is never rewritten (spec #359 US11).
   */
  proposed: ReadonlySet<unknown>;
}

// Merge the partial proposal over the current raw Tour. Only the fields the
// proposal names are touched; the top-level key order of the current document
// is preserved so the file reads as a minimal edit.
function mergeProposal(
  current: Record<string, unknown>,
  proposal: unknown
): { ok: true; tour: MergedTour } | { ok: false; rejection: CreationFailure } {
  const invalid = (issues: Issue[]) => ({
    ok: false as const,
    rejection: failure("INVALID_PROPOSAL", "The revise-tour arguments are invalid.", issues),
  });
  if (!isPlainObject(proposal)) {
    return invalid([{ path: "$", message: "the arguments must be an object" }]);
  }
  const issues: Issue[] = [];
  reportUnknownFields(proposal, PROPOSAL_FIELDS, "$", issues);

  const currentSteps = current.steps as unknown[];
  const updates = readUpdates(proposal.updateSteps, currentSteps.length, issues);
  const removals = readRemovals(proposal.removeSteps, currentSteps.length, issues);
  const insertions = readInsertions(proposal.insertSteps, currentSteps.length, issues);
  for (const index of updates.keys()) {
    if (removals.has(index)) {
      issues.push({
        path: "removeSteps",
        message: `step ${index} is both updated and removed; an index may only be one of them`,
      });
    }
  }
  if (issues.length > 0) {
    return invalid(issues);
  }

  const { steps, proposed } = applyEdits(currentSteps, updates, removals, insertions);
  if (steps.length === 0) {
    return {
      ok: false,
      rejection: failure("TOUR_STEPS_REQUIRED", "A tour requires at least one step."),
    };
  }

  const document: Record<string, unknown> = { ...current, steps };
  if (proposal.title !== undefined) document.title = proposal.title;
  if (proposal.description !== undefined) document.description = proposal.description;
  if (canonicalJson(document) === canonicalJson(current)) {
    return invalid([
      {
        path: "$",
        message: "must change at least one field or step; this proposal leaves the Tour unchanged",
      },
    ]);
  }
  return { ok: true, tour: { document, steps, proposed } };
}

// `updateSteps`: the whole step at a current index, replacing what the file
// holds. A repeated index replaces the same step twice, so the last entry wins.
function readUpdates(raw: unknown, stepCount: number, issues: Issue[]): Map<number, unknown> {
  const updates = new Map<number, unknown>();
  if (raw === undefined) return updates;
  if (!Array.isArray(raw)) {
    issues.push({ path: "updateSteps", message: "must be an array" });
    return updates;
  }
  for (let position = 0; position < raw.length; position++) {
    const entry = raw[position];
    const base = `updateSteps[${position}]`;
    if (!isPlainObject(entry)) {
      issues.push({ path: base, message: "must be the full step, with its current index in `index`" });
      continue;
    }
    const { index, ...fields } = entry;
    if (!isStepIndex(index, stepCount)) {
      issues.push({
        path: `${base}.index`,
        message: `must be the index of a current step (0 to ${stepCount - 1})`,
      });
      continue;
    }
    updates.set(index, fields);
  }
  return updates;
}

// `removeSteps`: unique current indices.
function readRemovals(raw: unknown, stepCount: number, issues: Issue[]): Set<number> {
  const removals = new Set<number>();
  if (raw === undefined) return removals;
  if (!Array.isArray(raw)) {
    issues.push({ path: "removeSteps", message: "must be an array" });
    return removals;
  }
  for (let position = 0; position < raw.length; position++) {
    const value = raw[position];
    const base = `removeSteps[${position}]`;
    if (!isStepIndex(value, stepCount)) {
      issues.push({ path: base, message: `must be the index of a current step (0 to ${stepCount - 1})` });
      continue;
    }
    if (removals.has(value)) {
      issues.push({ path: base, message: "is listed more than once" });
      continue;
    }
    removals.add(value);
  }
  return removals;
}

// `insertSteps`: full steps, each optionally anchored after a current index.
// -1 inserts at the start and an omitted `after` appends.
interface Insertions {
  start: unknown[];
  after: Map<number, unknown[]>;
  append: unknown[];
}

function readInsertions(raw: unknown, stepCount: number, issues: Issue[]): Insertions {
  const insertions: Insertions = { start: [], after: new Map(), append: [] };
  if (raw === undefined) return insertions;
  if (!Array.isArray(raw)) {
    issues.push({ path: "insertSteps", message: "must be an array" });
    return insertions;
  }
  for (let position = 0; position < raw.length; position++) {
    const entry = raw[position];
    const base = `insertSteps[${position}]`;
    if (!isPlainObject(entry)) {
      issues.push({ path: base, message: "must be a full step, with an optional `after` index" });
      continue;
    }
    const { after, ...fields } = entry;
    if (after === undefined) {
      insertions.append.push(fields);
      continue;
    }
    if (typeof after !== "number" || !Number.isInteger(after) || after < -1 || after >= stepCount) {
      issues.push({
        path: `${base}.after`,
        message: `must be a current step index (0 to ${stepCount - 1}), or -1 to insert at the start`,
      });
      continue;
    }
    if (after === -1) {
      insertions.start.push(fields);
    } else {
      const anchored = insertions.after.get(after) ?? [];
      anchored.push(fields);
      insertions.after.set(after, anchored);
    }
  }
  return insertions;
}

// Application order: replace updated steps, drop removed steps, then insert. An
// insertion anchored after a removed step keeps the place that step had. The
// returned set records which documents came from the proposal, by identity.
function applyEdits(
  currentSteps: unknown[],
  updates: ReadonlyMap<number, unknown>,
  removals: ReadonlySet<number>,
  insertions: Insertions
): { steps: unknown[]; proposed: Set<unknown> } {
  const proposed = new Set<unknown>(insertions.start);
  const steps: unknown[] = [...insertions.start];
  for (let index = 0; index < currentSteps.length; index++) {
    if (!removals.has(index)) {
      const updated = updates.get(index);
      if (updated === undefined) {
        steps.push(currentSteps[index]);
      } else {
        steps.push(updated);
        proposed.add(updated);
      }
    }
    for (const inserted of insertions.after.get(index) ?? []) {
      steps.push(inserted);
      proposed.add(inserted);
    }
  }
  for (const appended of insertions.append) {
    steps.push(appended);
    proposed.add(appended);
  }
  return { steps, proposed };
}

interface ValidatedRevision {
  /** The Tour as it will be written: decorated steps, top-level key order preserved. */
  document: Record<string, unknown>;
  steps: TourStep[];
}

// Validate the merged Tour exactly as a creation would: the top-level fields,
// the structural step rules, Mermaid and image references, and — for a Tour
// attached to a commit — the anchors of that commit and its renames. Unlike a
// creation, the stored `ref` need not be the current HEAD: a revision edits the
// Tour that exists.
async function validateRevision(
  ctx: WorkspaceContext,
  tour: MergedTour,
  tourPath: string
): Promise<({ ok: true } & ValidatedRevision) | { ok: false; rejection: CreationFailure }> {
  const kind = tourKind(tour.document);
  const tourName = tourImageDirectoryName(kind, path.basename(tourPath));
  const ref = typeof tour.document.ref === "string" && FULL_COMMIT_SHA.test(tour.document.ref)
    ? tour.document.ref
    : undefined;
  const baseRef = typeof tour.document.baseRef === "string" && FULL_COMMIT_SHA.test(tour.document.baseRef)
    ? tour.document.baseRef
    : undefined;

  const topLevel: Record<string, unknown> = { steps: tour.steps };
  if (tour.document.title !== undefined) topLevel.title = tour.document.title;
  if (tour.document.description !== undefined) topLevel.description = tour.document.description;
  const issues: Issue[] = validateProjectParams(topLevel).issues;
  issues.push(...(await validateMermaidDescriptions(tour.document)));
  issues.push(...validateImageDescriptions(tour.document, ctx, tourName));

  let steps: TourStep[] = [];
  let stepDocuments: unknown[] = tour.steps;
  if (baseRef !== undefined && ref !== undefined) {
    const structural = validateSteps(tour.steps, ctx, { kind: "structure" });
    issues.push(...structural.issues);
    // The commit anchors can only be staged against structurally valid steps:
    // with an invalid step, staging would add misleading "could not be read"
    // issues on top of the real one.
    if (structural.issues.length === 0) {
      const proposal: ValidatedProposal<ChangesParams> = {
        ctx,
        params: { baseRef, headRef: ref },
        rawSteps: tour.steps,
        steps: structural.steps ?? [],
      };
      let staged: StagedCommitAnchors;
      try {
        staged = await stageCommitAnchors(proposal, {
          mergeBaseSha: baseRef,
          includesLocalChanges: false,
        });
      } catch (error) {
        // A stored commit that no longer resolves is an unreadable Git state,
        // not an invalid proposal: the caller reports it as an IO failure.
        throw new Error(
          `Unable to validate the Tour against commit ${ref} (base ${baseRef}): ${(error as Error).message}`
        );
      }
      issues.push(...staged.issues);
      steps = staged.steps;
      // A step the proposal supplied is decorated exactly as a Changes Tour is
      // created: the reader opens the diff of the stored comparison. A step it
      // did not describe keeps the document the file holds, so a revision of one
      // step changes one step.
      stepDocuments = tour.steps.map((step) =>
        tour.proposed.has(step) ? decorateDiffStep(step, staged.renames) : step
      );
    }
  } else {
    const validated = validateSteps(tour.steps, ctx);
    issues.push(...validated.issues);
    steps = validated.steps ?? [];
  }
  if (issues.length > 0) {
    return {
      ok: false,
      rejection: failure("INVALID_PROPOSAL", "The revised Tour is invalid.", issues),
    };
  }

  const document: Record<string, unknown> = { ...tour.document, steps: stepDocuments };
  if (!validateCodetourTour(document)) {
    return {
      ok: false,
      rejection: failure(
        "SCHEMA_VALIDATION_FAILED",
        "The revised Tour did not validate against the CodeTour schema.",
        schemaIssues(validateCodetourTour.errors ?? [])
      ),
    };
  }
  return { ok: true, document, steps };
}

function decorateDiffStep(step: unknown, renames: ReadonlyMap<string, string>): unknown {
  if (!isPlainObject(step) || typeof step.file !== "string") return step;
  const file = path.posix.normalize(normalizeSlashes(step.file));
  const baseFile = renames.get(file);
  return {
    ...step,
    file,
    ...(baseFile !== undefined ? { baseFile } : {}),
    display: "diff",
  };
}

function reportUnknownFields(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  errorPath: string,
  issues: Issue[]
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      issues.push({
        path: errorPath === "$" ? key : `${errorPath}.${key}`,
        message: `unknown field (allowed fields: ${allowed.join(", ")})`,
      });
    }
  }
}

// Key-order-insensitive form of a document, so "nothing changed" is decided on
// the values and not on how a proposer spelled them.
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, candidate) =>
    isPlainObject(candidate)
      ? Object.fromEntries(
          Object.entries(candidate).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        )
      : candidate
  );
}

async function persistTour(
  ctx: WorkspaceContext,
  tourPath: string,
  content: string
): Promise<CreationFailure | null> {
  try {
    await writeTourAtomic(ctx, path.relative(ctx.root, tourPath), content);
  } catch (error) {
    if (error instanceof OutputPathError) {
      return failure("OUTPUT_PATH_ESCAPES_WORKSPACE", error.message);
    }
    throw error;
  }
  return null;
}
