/**
 * The authoritative CodeTour reading-session manager (spec #457 decision 5,
 * ticket #464).
 *
 * One reading session holds what a reader is reading: the canonical Tour
 * Workspace (ADR 0037), the Tours discovered there, the selected Tour and Tour
 * Step, and a selection revision that starts at 0 for the initial selection
 * and is bumped by every later actual change of Tour or Step. The MCP App view
 * and the ACP façade are two adapters over this one
 * authority — neither keeps a selection state of its own, so a selection made
 * through one interface is the selection the other interface reads, and two
 * readers never mix because every session carries its own explicit identity.
 *
 * Association is always explicit: a session is opened under an identity the
 * manager issues (`open`), under an identity its caller owns (`associate`, the
 * ACP façade's Host Session), or restored by presenting an identity the
 * manager already holds (`restore`). Nothing is ever inferred from a thread,
 * a workspace or an arrival order, and an identity this manager does not hold
 * is refused rather than guessed at.
 *
 * Restoration reuses a selection only when it is still valid — the Tour is
 * still discovered and the Step still exists — and only inside the same
 * session. A new session starts isolated, and a target that disappeared falls
 * back to a valid selection instead of reusing undue state.
 *
 * The manager names no agent, no model and no process: discovery is injected
 * (the production default is the shared `discoverWorkspaceTours`), and
 * selecting costs no LLM call by construction.
 */
import { randomUUID } from "node:crypto";
import type { CodeTour } from "../store";
import { canonicalWorkspacePath } from "../core/workspacePath";
import { discoverWorkspaceTours } from "./workspaceTours";

/** The Tour a session is reading, and the Step it is on. */
export interface ReadingSelection {
  tour: CodeTour;
  stepIndex: number;
}

/** One reading session, as its adapters read it. */
export interface ReadingSession {
  /** The session's explicit identity, issued by the manager or its caller. */
  readonly id: string;
  /** The canonical spelling of the Tour Workspace (ADR 0037). */
  readonly workspace: string;
  /** Every Tour the workspace holds, as discovery last listed them. */
  readonly tours: readonly CodeTour[];
  /** The selected Tour and Tour Step, or nothing in a workspace without Tours. */
  readonly selection: ReadingSelection | undefined;
  /**
   * The identity of the current selection. A newly opened session's initial
   * selection is revision 0; every later actual change of Tour or Step,
   * including none -> first Tour/Step on a restore, bumps it. An operation
   * that settled against an older revision belongs to a selection the reader
   * has left (ADR 0049); re-selecting the Step already selected bumps nothing.
   */
  readonly revision: number;
}

/** A session identity this manager does not hold. */
export class UnknownReadingSessionError extends Error {
  constructor(sessionId: string) {
    super("Unknown reading session: " + sessionId + ". Associate explicitly before selecting.");
    this.name = "UnknownReadingSessionError";
  }
}

/** A session identity held for a different Tour Workspace than the one named. */
export class WorkspaceMismatchError extends Error {
  constructor(sessionId: string) {
    super("Reading session " + sessionId + " belongs to a different Tour Workspace.");
    this.name = "WorkspaceMismatchError";
  }
}

/** A Tour identity discovery does not list in the session's workspace. */
export class UnknownTourError extends Error {
  constructor(tourId: string) {
    super("Requested Tour is no longer available in this workspace: " + tourId);
    this.name = "UnknownTourError";
  }
}

/** A Step position the selected Tour does not hold. */
export class UnknownStepError extends Error {
  constructor(stepIndex: number) {
    super("Requested Step is no longer available in this Tour: " + stepIndex);
    this.name = "UnknownStepError";
  }
}

export interface ReadingSessionManagerOptions {
  /** Tour discovery for a canonical workspace root. */
  discover?: (workspace: string) => Promise<CodeTour[]>;
  /** The canonical spelling of a workspace root (ADR 0037). */
  canonicalize?: (workspace: string) => string;
  /** Fresh reading-session identities. */
  newSessionId?: () => string;
}

interface MutableReadingSession {
  id: string;
  workspace: string;
  tours: CodeTour[];
  selection: ReadingSelection | undefined;
  revision: number;
}

/** Whether a Step position exists in a Tour: position 0 in a Tour without Steps. */
function stepIndexValid(tour: CodeTour, index: number): boolean {
  return tour.steps.length === 0
    ? index === 0
    : Number.isSafeInteger(index) && index >= 0 && index < tour.steps.length;
}

export class ReadingSessionManager {
  private readonly discover: (workspace: string) => Promise<CodeTour[]>;
  private readonly canonicalize: (workspace: string) => string;
  private readonly newSessionId: () => string;
  private readonly sessions = new Map<string, MutableReadingSession>();
  /**
   * One queue per session: an operation that stalls (a slow discovery) cannot
   * overwrite a newer selection with a stale result — operations apply in
   * arrival order, each against the latest state (spec #457 decision 5).
   */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(options: ReadingSessionManagerOptions = {}) {
    this.discover = options.discover ?? discoverWorkspaceTours;
    this.canonicalize = options.canonicalize ?? canonicalWorkspacePath;
    this.newSessionId = options.newSessionId ?? randomUUID;
  }

  /** A read-only snapshot of a session, or `undefined` when it is not held. */
  current(sessionId: string): ReadingSession | undefined {
    const session = this.sessions.get(sessionId);
    return session ? snapshotOf(session) : undefined;
  }

  /**
   * Opens a new, isolated reading session on a workspace, under an identity
   * the manager issues. Reading starts on the first Tour's first Step, or
   * selects nothing in a workspace without Tours.
   */
  async open(input: { workspace: string }): Promise<ReadingSession> {
    const workspace = this.canonicalize(input.workspace);
    const session: MutableReadingSession = {
      id: this.newSessionId(),
      workspace,
      tours: [],
      selection: undefined,
      revision: 0
    };
    this.sessions.set(session.id, session);
    await this.refresh(session, true);
    return snapshotOf(session);
  }

  /**
   * Associates a caller-owned identity with a workspace explicitly — the ACP
   * façade's Host Session, whose identity the Host already knows. An identity
   * not yet held starts a new isolated session under that identity; a held
   * identity on the same workspace restores its still-valid selection; a held
   * identity naming a different workspace is refused, never re-associated
   * silently.
   */
  async associate(input: { workspace: string; sessionId: string }): Promise<ReadingSession> {
    const workspace = this.canonicalize(input.workspace);
    return this.serialized(input.sessionId, async () => {
      const held = this.sessions.get(input.sessionId);
      if (held) {
        if (held.workspace !== workspace) {
          throw new WorkspaceMismatchError(input.sessionId);
        }
        await this.refresh(held);
        return snapshotOf(held);
      }
      const session: MutableReadingSession = {
        id: input.sessionId,
        workspace,
        tours: [],
        selection: undefined,
        revision: 0
      };
      this.sessions.set(session.id, session);
      await this.refresh(session, true);
      return snapshotOf(session);
    });
  }

  /**
   * Restores a held session for a view that presents its identity again — the
   * same session only. A still-valid selection is reused unchanged; a target
   * that disappeared falls back to a valid selection and reuses no undue
   * state. An identity this manager does not hold is refused: association is
   * explicit, never inferred from a thread or an arrival order.
   */
  async restore(input: { workspace: string; sessionId: string }): Promise<ReadingSession> {
    return this.serialized(input.sessionId, async () => {
      const session = this.requireHeld(input.sessionId, input.workspace);
      await this.refresh(session);
      return snapshotOf(session);
    });
  }

  /**
   * Selects a Tour and a Step inside a held session, against the Tours
   * discovery lists now. A refused selection changes nothing; re-selecting
   * what is already selected bumps no revision; any actual change bumps it.
   */
  async select(input: {
    sessionId: string;
    workspace: string;
    tourId: string;
    stepIndex: number;
  }): Promise<ReadingSession> {
    return this.serialized(input.sessionId, async () => {
      const session = this.requireHeld(input.sessionId, input.workspace);
      await this.refresh(session);
      const tour = session.tours.find(candidate => candidate.id === input.tourId);
      if (!tour) {
        throw new UnknownTourError(input.tourId);
      }
      if (!stepIndexValid(tour, input.stepIndex)) {
        throw new UnknownStepError(input.stepIndex);
      }
      const current = session.selection;
      if (current && current.tour.id === tour.id && current.stepIndex === input.stepIndex) {
        return snapshotOf(session);
      }
      session.selection = { tour, stepIndex: input.stepIndex };
      session.revision += 1;
      return snapshotOf(session);
    });
  }

  /** Removes a held session; answers whether it was held. */
  close(sessionId: string): boolean {
    this.queues.delete(sessionId);
    return this.sessions.delete(sessionId);
  }

  /** Runs one session's operations in arrival order, each against the latest state. */
  private serialized<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(sessionId) ?? Promise.resolve();
    const result = previous.then(operation);
    // The stored tail never rejects, so the next operation always runs.
    this.queues.set(sessionId, result.then(() => undefined, () => undefined));
    return result;
  }

  /** The held session, or the refusal an unknown or mismatched identity earns. */
  private requireHeld(sessionId: string, workspace: string): MutableReadingSession {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new UnknownReadingSessionError(sessionId);
    }
    if (session.workspace !== this.canonicalize(workspace)) {
      throw new WorkspaceMismatchError(sessionId);
    }
    return session;
  }

  /**
   * Re-discovers the workspace's Tours and keeps the selection still valid.
   * The first discovery of a newly opened session establishes the revision-0
   * baseline. On every later refresh, none -> first Tour/Step is an actual
   * selection change and therefore bumps the revision like every other change.
   */
  private async refresh(session: MutableReadingSession, initialOpen = false): Promise<void> {
    session.tours = await this.discover(session.workspace);
    const remembered = session.selection;
    if (!remembered) {
      const selection = session.tours.length > 0
        ? { tour: session.tours[0], stepIndex: 0 }
        : undefined;
      if (selection && !initialOpen) session.revision += 1;
      session.selection = selection;
      return;
    }
    const tour = session.tours.find(candidate => candidate.id === remembered.tour.id);
    if (tour && stepIndexValid(tour, remembered.stepIndex)) {
      session.selection = { tour, stepIndex: remembered.stepIndex };
    } else {
      // The target disappeared: no undue state is reused.
      session.selection = session.tours.length > 0 ? { tour: session.tours[0], stepIndex: 0 } : undefined;
      session.revision += 1;
    }
  }
}

/** A read-only snapshot, so an adapter can never mutate a session behind the manager. */
function snapshotOf(session: MutableReadingSession): ReadingSession {
  return {
    id: session.id,
    workspace: session.workspace,
    tours: [...session.tours],
    selection: session.selection ? { ...session.selection } : undefined,
    revision: session.revision
  };
}
