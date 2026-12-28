import { test } from "node:test";
import * as assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodeTour } from "../store";
import {
  ReadingSessionManager,
  UnknownReadingSessionError,
  UnknownStepError,
  UnknownTourError,
  WorkspaceMismatchError
} from "./readingSession";

/**
 * The authoritative reading-session manager, asserted at its own seam
 * (ticket #464, spec #457 decision 5): the canonical Tour Workspace, the Tour,
 * the Tour Step and the selection revision one reading session holds, shared
 * by the MCP App view and the ACP façade. Discovery and identity are injected,
 * so these tests name the behavior, not the file system.
 */

function tour(id: string, title: string, stepTitles: string[]): CodeTour {
  return {
    id,
    title,
    steps: stepTitles.map(stepTitle => ({ title: stepTitle, description: stepTitle + " description." }))
  };
}

/** A discovery that answers the Tours a workspace holds, by canonical root. */
function discoveryOf(toursByWorkspace: Record<string, CodeTour[]>) {
  return async (workspace: string): Promise<CodeTour[]> => toursByWorkspace[workspace] ?? [];
}

/** A manager whose workspace spellings and session identities are pinned. */
function managerOver(
  toursByWorkspace: Record<string, CodeTour[]>,
  ids: string[] = ["session-1", "session-2", "session-3"]
): ReadingSessionManager {
  let next = 0;
  return new ReadingSessionManager({
    discover: discoveryOf(toursByWorkspace),
    canonicalize: workspace => workspace,
    newSessionId: () => ids[next++] ?? "session-" + next
  });
}

test("a new reading session opens isolated on the workspace's first Tour and first Step", async () => {
  const alpha = tour("file:///a.tour", "Alpha", ["One", "Two"]);
  const beta = tour("file:///b.tour", "Beta", ["Three"]);
  const manager = managerOver({ "/ws": [alpha, beta] });

  const session = await manager.open({ workspace: "/ws" });

  assert.equal(session.id, "session-1", "the manager issues the session identity");
  assert.equal(session.workspace, "/ws", "the session holds its Tour Workspace");
  assert.deepEqual(session.tours.map(item => item.id), ["file:///a.tour", "file:///b.tour"]);
  assert.equal(session.selection?.tour.id, "file:///a.tour", "reading starts on the first Tour");
  assert.equal(session.selection?.stepIndex, 0, "and on its first Step");
  assert.equal(session.revision, 0, "a fresh selection is revision 0");

  // The same state is readable back through the manager's own seam.
  assert.deepEqual(manager.current("session-1"), session);
  assert.equal(manager.current("session-unknown"), undefined);
});

test("a workspace without Tours opens a session that selects nothing", async () => {
  const manager = managerOver({ "/empty": [] });

  const session = await manager.open({ workspace: "/empty" });

  assert.equal(session.selection, undefined);
  assert.deepEqual(session.tours, []);
  assert.equal(session.revision, 0);
});

test("two new sessions on one workspace are isolated from each other", async () => {
  const alpha = tour("file:///a.tour", "Alpha", ["One", "Two"]);
  const manager = managerOver({ "/ws": [alpha] });

  const first = await manager.open({ workspace: "/ws" });
  const second = await manager.open({ workspace: "/ws" });

  assert.notEqual(first.id, second.id, "each opening issues its own identity");
  await manager.select({ sessionId: first.id, workspace: "/ws", tourId: alpha.id, stepIndex: 1 });

  assert.equal(manager.current(first.id)?.selection?.stepIndex, 1);
  assert.equal(
    manager.current(second.id)?.selection?.stepIndex,
    0,
    "moving the first session leaves the second session's selection untouched"
  );
});

test("closing a session removes it, and closing twice is not an error", async () => {
  const manager = managerOver({ "/ws": [tour("file:///a.tour", "Alpha", ["One"])] });
  const session = await manager.open({ workspace: "/ws" });

  assert.equal(manager.close(session.id), true);
  assert.equal(manager.current(session.id), undefined);
  assert.equal(manager.close(session.id), false, "a session closed twice is not an error");
});

test("a selection change bumps the revision; re-selecting the same Step bumps nothing", async () => {
  const alpha = tour("file:///a.tour", "Alpha", ["One", "Two"]);
  const manager = managerOver({ "/ws": [alpha] });
  const session = await manager.open({ workspace: "/ws" });

  const same = await manager.select({ sessionId: session.id, workspace: "/ws", tourId: alpha.id, stepIndex: 0 });
  assert.equal(same.revision, 0, "re-selecting the Step already selected bumps nothing (ADR 0049)");

  const moved = await manager.select({ sessionId: session.id, workspace: "/ws", tourId: alpha.id, stepIndex: 1 });
  assert.equal(moved.revision, 1, "an actual change of Step bumps the revision");
  assert.equal(moved.selection?.stepIndex, 1);
});

test("a refused selection changes nothing", async () => {
  const alpha = tour("file:///a.tour", "Alpha", ["One", "Two"]);
  const manager = managerOver({ "/ws": [alpha] });
  const session = await manager.open({ workspace: "/ws" });
  await manager.select({ sessionId: session.id, workspace: "/ws", tourId: alpha.id, stepIndex: 1 });
  const before = manager.current(session.id)!;

  await assert.rejects(
    manager.select({ sessionId: session.id, workspace: "/ws", tourId: "file:///gone.tour", stepIndex: 0 }),
    UnknownTourError
  );
  await assert.rejects(
    manager.select({ sessionId: session.id, workspace: "/ws", tourId: alpha.id, stepIndex: 99 }),
    UnknownStepError
  );
  await assert.rejects(
    manager.select({ sessionId: session.id, workspace: "/ws", tourId: alpha.id, stepIndex: -1 }),
    UnknownStepError
  );
  await assert.rejects(
    manager.select({ sessionId: "session-unknown", workspace: "/ws", tourId: alpha.id, stepIndex: 0 }),
    UnknownReadingSessionError
  );

  assert.deepEqual(manager.current(session.id), before, "no refusal mutated the selection or its revision");
});

test("two workspaces with identical Tour ids never share a selection", async () => {
  // The same Tour identity string discovered in two different Tour Workspaces:
  // a selection is scoped to the canonical workspace and the session, never to
  // the Tour id alone (ticket #464).
  const shared = tour("file:///shared.tour", "Shared", ["One", "Two"]);
  const manager = managerOver({ "/ws-a": [shared], "/ws-b": [shared] });
  const inA = await manager.open({ workspace: "/ws-a" });
  const inB = await manager.open({ workspace: "/ws-b" });

  await manager.select({ sessionId: inA.id, workspace: "/ws-a", tourId: shared.id, stepIndex: 1 });

  assert.equal(manager.current(inA.id)?.selection?.stepIndex, 1);
  assert.equal(manager.current(inB.id)?.selection?.stepIndex, 0, "workspace B's selection is untouched");
  assert.equal(manager.current(inB.id)?.revision, 0);
  // Even a call naming workspace B against workspace A's session is refused.
  await assert.rejects(
    manager.select({ sessionId: inA.id, workspace: "/ws-b", tourId: shared.id, stepIndex: 1 }),
    WorkspaceMismatchError
  );
});

test("two spellings of one workspace share one session space (ADR 0037)", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "codetour-reading-")));
  try {
    mkdirSync(join(root, "repo"));
    const link = join(root, "linked");
    symlinkSync(join(root, "repo"), link, "dir");
    const alpha = tour("file:///a.tour", "Alpha", ["One"]);
    const manager = new ReadingSessionManager({
      discover: async () => [alpha],
      newSessionId: () => "session-1"
      // The default canonicalization is the real ADR 0037 rule.
    });

    const session = await manager.open({ workspace: link });
    assert.equal(session.workspace, join(root, "repo"), "the session holds the canonical spelling");

    // A select naming another spelling of the same workspace is accepted.
    const selected = await manager.select({
      sessionId: session.id,
      workspace: join(root, "repo") + "/",
      tourId: alpha.id,
      stepIndex: 0
    });
    assert.equal(selected.revision, 0, "re-selecting the same Step through another spelling bumps nothing");

    // A genuinely different root is refused, not treated as the same workspace.
    await assert.rejects(
      manager.select({ sessionId: session.id, workspace: root, tourId: alpha.id, stepIndex: 0 }),
      WorkspaceMismatchError
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("restore reuses a still-valid selection of the same session only", async () => {
  const alpha = tour("file:///a.tour", "Alpha", ["One", "Two"]);
  const manager = managerOver({ "/ws": [alpha] });
  const session = await manager.open({ workspace: "/ws" });
  await manager.select({ sessionId: session.id, workspace: "/ws", tourId: alpha.id, stepIndex: 1 });
  const before = manager.current(session.id)!;

  const restored = await manager.restore({ workspace: "/ws", sessionId: session.id });

  assert.equal(restored.selection?.tour.id, alpha.id);
  assert.equal(restored.selection?.stepIndex, 1, "the same session's selection is restored");
  assert.equal(restored.revision, before.revision, "restoration is not a selection change");
});

test("restore refuses an identity the manager does not hold", async () => {
  const manager = managerOver({ "/ws": [tour("file:///a.tour", "Alpha", ["One"])] });
  await assert.rejects(
    manager.restore({ workspace: "/ws", sessionId: "session-unknown" }),
    UnknownReadingSessionError
  );
});

test("a target that disappeared reuses no undue state on restore", async () => {
  const alpha = tour("file:///a.tour", "Alpha", ["One", "Two"]);
  const beta = tour("file:///b.tour", "Beta", ["Three"]);
  const tours: Record<string, CodeTour[]> = { "/ws": [alpha, beta] };
  const manager = managerOver(tours);
  const session = await manager.open({ workspace: "/ws" });
  await manager.select({ sessionId: session.id, workspace: "/ws", tourId: alpha.id, stepIndex: 1 });
  const before = manager.current(session.id)!;

  // The Tour the session was reading disappears from discovery.
  tours["/ws"] = [beta];
  const restored = await manager.restore({ workspace: "/ws", sessionId: session.id });

  assert.equal(restored.selection?.tour.id, beta.id, "reading falls back to a Tour that still exists");
  assert.equal(restored.selection?.stepIndex, 0);
  assert.ok(restored.revision > before.revision, "the fallback is a selection change, not a silent reuse");
});

test("associate opens a caller-owned identity explicitly, and never across workspaces", async () => {
  const alpha = tour("file:///a.tour", "Alpha", ["One", "Two"]);
  const manager = managerOver({ "/ws": [alpha], "/other": [alpha] });

  const associated = await manager.associate({ workspace: "/ws", sessionId: "host-session-1" });
  assert.equal(associated.id, "host-session-1", "the caller's identity is held as issued");
  assert.equal(associated.selection?.tour.id, alpha.id);

  await manager.select({ sessionId: "host-session-1", workspace: "/ws", tourId: alpha.id, stepIndex: 1 });
  const again = await manager.associate({ workspace: "/ws", sessionId: "host-session-1" });
  assert.equal(again.selection?.stepIndex, 1, "re-associating the same identity restores, not resets");

  await assert.rejects(
    manager.associate({ workspace: "/other", sessionId: "host-session-1" }),
    WorkspaceMismatchError,
    "the same identity behind a different workspace is refused, never re-associated silently"
  );
});

test("a slow operation cannot overwrite a newer selection", async () => {
  const alpha = tour("file:///a.tour", "Alpha", ["One", "Two", "Three"]);
  let releaseSlow: (() => void) | undefined;
  const gate = new Promise<void>(resolve => { releaseSlow = resolve; });
  let discoveries = 0;
  const manager = new ReadingSessionManager({
    discover: async () => {
      discoveries += 1;
      if (discoveries === 2) await gate; // the first select's discovery is slow
      return [alpha];
    },
    canonicalize: workspace => workspace,
    newSessionId: () => "session-1"
  });
  const session = await manager.open({ workspace: "/ws" }); // discovery 1

  // Two selections arrive back to back; the first one's discovery stalls.
  const slow = manager.select({ sessionId: session.id, workspace: "/ws", tourId: alpha.id, stepIndex: 1 });
  const fast = manager.select({ sessionId: session.id, workspace: "/ws", tourId: alpha.id, stepIndex: 2 });
  releaseSlow!();
  await Promise.all([slow, fast]);

  const current = manager.current(session.id)!;
  assert.equal(
    current.selection?.stepIndex,
    2,
    "the later arrival wins; the stalled operation cannot overwrite it with a stale result"
  );
  assert.equal(current.revision, 2, "both changes applied, in arrival order, with monotonic revisions");
});
