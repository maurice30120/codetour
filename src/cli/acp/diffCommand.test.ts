import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as acp from "@agentclientprotocol/sdk";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ZED_UNAVAILABLE_MESSAGE } from "../openStepDiff";
import { stepDiffSnapshotDirectory } from "../stepDiffSnapshots";
import type { StepQuestion } from "./agent";
import { canonicalWorkspacePath } from "../../core/workspacePath";
import { connect, openSession, workspace } from "../../test/acpHost";
import { changesWorkspace, modifiedChangesWorkspace } from "../../test/changesWorkspace";
import { childProcessesStartedBy, startedOtherThanGit } from "../../test/startedProcesses";

/**
 * The comparison section a Step Block carries and the /diff command (spec
 * #439, ticket #443), asserted on the wire a Host sees through the same
 * in-memory ACP client as agent.test.ts: the comparison under the numbered
 * title, the mirror's life across session/close, and every outcome /diff
 * writes — the launch read back from the injected launcher's argv, or the
 * English explanation of why nothing opened. The block's own text is asserted
 * in block.test.ts.
 */

test(
  "a Step that compares a change carries its comparison under the numbered title, and closing the Tour purges the mirror",
  { timeout: 30_000 },
  async () => {
    const { root, baseRef, ref } = modifiedChangesWorkspace();
    const host = connect();
    try {
      const session = await openSession(host, root);
      // The Tour opens on its first Step, which compares nothing: the block the
      // session writes on opening carries no comparison section. Moving to the
      // Step that comments the change is what writes one.
      await host.waitForBlocks(1);
      assert.ok(
        !host.blocks[0].includes("Step Diff Link"),
        `Expected the Step the session opened on to compare nothing in:\n${host.blocks[0]}`
      );
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(2);

      const lines = host.blocks[1].split("\n");
      // The numbered title heads the block (spec #439), and the comparison
      // follows it: the file with its known line, then both commits.
      assert.equal(
        lines[0],
        "## 2 / 2 — The rule",
        `Expected the numbered title to head the block in:\n${host.blocks[1]}`
      );
      assert.equal(
        lines[2],
        "src/example.ts:2 — base `" + baseRef.slice(0, 7) + "` → arrival `" + ref.slice(0, 7) + "`",
        `Expected the file, the line and both commits under the heading in:\n${host.blocks[1]}`
      );
      // The available-version link and the /diff action are lines of their own,
      // and the internal command no longer appears in the visible text.
      const link = lines[3];
      assert.ok(
        link.startsWith("[Step Diff Link — available version](file://"),
        `Expected the available-version link in:\n${host.blocks[1]}`
      );
      assert.equal(
        lines[4],
        "Native diff — /diff",
        `Expected the /diff action beside the link in:\n${host.blocks[1]}`
      );
      assert.ok(
        !host.blocks[1].includes("--internal-open-step-diff"),
        `Expected no internal command in:\n${host.blocks[1]}`
      );
      // Its sides are the commits' snapshots, read back from the mirror.
      const target = link.slice(link.indexOf("](") + 2, -1);
      assert.ok(target.startsWith("file://"), `Expected a file URL in: ${target}`);
      const arrivalPath = fileURLToPath(target);
      assert.equal(readFileSync(arrivalPath, "utf8"), "const alpha = 1;\nconst beta = 22;\n");

      // Closing the Tour deletes the two sides it materialised.
      await host.connection.agent.request(acp.methods.agent.session.close, {
        sessionId: session.sessionId
      });
      assert.equal(existsSync(arrivalPath), false, "the Tour's snapshots go when it closes");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

/**
 * A session can open on the Step that comments the change, and then its very
 * first block is the one that carries the Step Diff Link: the reader sees the
 * comparison the Tour declares before moving anywhere, and still no editor
 * moves (spec #428, ticket #433, ticket #437).
 */
test(
  "a session that opens on a Step comparing a change writes its comparison under the title, and moves nothing",
  { timeout: 30_000 },
  async () => {
    const { root, baseRef, ref } = modifiedChangesWorkspace();
    // The same repository, with the comparison first: the Step the session
    // opens on is the one that comments the change.
    writeFileSync(
      path.join(root, ".tours", "changes.tour"),
      JSON.stringify({
        title: "Changes",
        baseRef,
        ref,
        steps: [
          {
            title: "The rule",
            description: "The rule changed.",
            file: "src/example.ts",
            display: "diff",
            line: 2
          }
        ]
      })
    );
    const host = connect();
    try {
      const session = await openSession(host, root);
      assert.deepEqual(
        session.configOptions?.map(option => option.id),
        ["tour", "step"],
        "the session announces its two selectors"
      );
      await host.waitForBlocks(1);

      const lines = host.blocks[0].split("\n");
      assert.equal(
        lines[0],
        "## 1 / 1 — The rule",
        `Expected the numbered title to head the opening block in:\n${host.blocks[0]}`
      );
      assert.equal(
        lines[2],
        "src/example.ts:2 — base `" + baseRef.slice(0, 7) + "` → arrival `" + ref.slice(0, 7) + "`",
        `Expected the comparison under the heading in:\n${host.blocks[0]}`
      );
      assert.ok(
        lines[3].startsWith("[Step Diff Link — available version](file://"),
        `Expected the available-version link in:\n${host.blocks[0]}`
      );
      assert.equal(
        lines[4],
        "Native diff — /diff",
        `Expected the /diff action in:\n${host.blocks[0]}`
      );
      // Nothing behind the comparison section moves: the description, then the
      // rule, exactly as a change writes them.
      assert.ok(
        host.blocks[0].endsWith("The rule changed.\n\n---"),
        `Expected the description and the rule at the tail in:\n${host.blocks[0]}`
      );

      // A link is not a move: opening the session walks no editor anywhere.
      await host.settle();
      assert.equal(host.follows.length, 0, "opening a session moves nothing, link or not");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

/**
 * The `/diff` command (spec #439, ticket #443): announced in the one local
 * command list with /next and /prev (asserted in the announcement tests in
 * commands.test.ts), then handled locally against the selection confirmed
 * when it was typed.
 */

test(
  "typing /diff opens the native diff of the Step the session is reading, on the Tour's two commits",
  { timeout: 30_000 },
  async () => {
    const { root, baseRef, ref } = modifiedChangesWorkspace();
    // The launcher is injected: the test reads the argv a real launch would run
    // and touches no process (ADR 0048's pure plan, executed through a fake).
    const launched: string[][] = [];
    const questions: StepQuestion[] = [];
    const host = connect({
      conversation: {
        ask: async question => {
          questions.push(question);
          return "An answer no command asked for.";
        }
      },
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const started = await childProcessesStartedBy(async () => {
        const session = await openSession(host, root);
        const select = (value: string) =>
          host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId: session.sessionId,
            configId: "step",
            value
          });

        // Selecting a Step opens no diff and launches no process (spec #439,
        // US 19): the walk alone never reaches the launcher.
        await select("1");
        await host.waitForBlocks(2);
        await host.settle();
        assert.deepEqual(launched, [], "a selection alone launches nothing");

        // The exact command, typed in the panel.
        const answered = await host.connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "/diff" }]
        });
        assert.equal(answered.stopReason, "end_turn");
        await host.waitForBlocks(3);
      });

      // One launch, on the editor's own CLI: the existing window, the base side
      // on the left and the arrival side on the right at the Step's line.
      assert.equal(launched.length, 1, "one command, one launch");
      const [ command, ...args ] = launched[0];
      assert.equal(command, "zed");
      assert.deepEqual(args.slice(0, 2), [ "-e", "--diff" ]);
      const basePath = args[2];
      const arrival = args[3];
      assert.ok(
        arrival.endsWith(":2"),
        `Expected the Step's line on the arrival side in: ${arrival}`
      );
      const arrivalPath = arrival.slice(0, -2);
      assert.ok(
        basePath.includes(path.sep + "base" + path.sep),
        `Expected the base side on the left in: ${basePath}`
      );
      assert.ok(
        arrivalPath.includes(path.sep + "arrival" + path.sep),
        `Expected the arrival side on the right in: ${arrivalPath}`
      );

      // Both sides are the Tour's commits, read back from the mirror — never
      // the worktree (ADR 0018, ADR 0043) — written read-only under the
      // workspace's own Git directory.
      assert.equal(readFileSync(basePath, "utf8"), "const alpha = 1;\nconst beta = 2;\n");
      assert.equal(readFileSync(arrivalPath, "utf8"), "const alpha = 1;\nconst beta = 22;\n");
      // Use the workspace's canonical native real path on both sides: the
      // JavaScript realpath keeps a Windows 8.3 short name while Git and the
      // native call answer the long on-disk spelling; a temp directory may
      // also be symlinked.
      const canonicalBasePath = canonicalWorkspacePath(basePath);
      const canonicalSnapshotDirectory = canonicalWorkspacePath(stepDiffSnapshotDirectory(root));
      assert.ok(
        canonicalBasePath.startsWith(canonicalSnapshotDirectory + path.sep),
        `Expected the mirror under the workspace's Git directory in: ${basePath}\n` +
          `Canonical base: ${canonicalBasePath}\nCanonical mirror: ${canonicalSnapshotDirectory}`
      );
      assert.equal(statSync(arrivalPath).mode & 0o777, 0o444, "the reader cannot save over a capture");

      // The panel confirms what opened, naming the Step and the pair compared.
      const confirmation = host.blocks[2];
      assert.ok(
        confirmation.startsWith("Native diff opened"),
        `Expected a confirmation in: ${confirmation}`
      );
      assert.ok(
        confirmation.includes("2 / 2 — The rule"),
        `Expected the Step named in: ${confirmation}`
      );
      assert.ok(
        confirmation.includes("src/example.ts:2"),
        `Expected the file and its line named in: ${confirmation}`
      );
      assert.ok(
        confirmation.includes(baseRef.slice(0, 7)) && confirmation.includes(ref.slice(0, 7)),
        `Expected both commits named in: ${confirmation}`
      );

      // No model was called and no process but Git was started: the command is
      // the façade's own work, and the launch went through the injected seam.
      assert.deepEqual(questions, [], "/diff asks no agent anything");
      assert.deepEqual(
        startedOtherThanGit(started),
        [],
        "/diff starts no process but git"
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a /diff keeps the Step confirmed when it was typed, even if the selection moves before the launch",
  { timeout: 30_000 },
  async () => {
    const { root } = modifiedChangesWorkspace();
    const launched: string[][] = [];
    // A launcher that holds the launch until the test lets it go, so the
    // selection can move while the command is in flight.
    let releaseLaunch!: () => void;
    let markLaunched!: () => void;
    const launchStarted = new Promise<void>(resolve => {
      markLaunched = resolve;
    });
    const gate = new Promise<void>(resolve => {
      releaseLaunch = resolve;
    });
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: {
          spawn: async (command, args) => {
            launched.push([ command, ...args ]);
            markLaunched();
            await gate;
          }
        }
      }
    });
    try {
      const session = await openSession(host, root);
      const select = (value: string) =>
        host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId: session.sessionId,
          configId: "step",
          value
        });
      await select("1");
      await host.waitForBlocks(2);

      // Type /diff on Step 2, then move the selection before the launch lands.
      const answered = await host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "/diff" }]
      });
      assert.equal(answered.stopReason, "end_turn");
      await launchStarted;
      await select("0");
      releaseLaunch();
      // The open, the Step 2 block, the confirmation, and the Step 1 block the
      // move wrote behind the in-flight command.
      await host.waitForBlocks(4);

      // The diff that opened is Step 2's, not the Step the session moved to:
      // the selection confirmed at request time is the one the command used.
      assert.equal(launched.length, 1, "one command, one launch");
      const arrival = launched[0][4];
      assert.ok(
        arrival.endsWith(":2"),
        `Expected the line of the Step the command was typed on in: ${arrival}`
      );
      const confirmation = host.blocks[2];
      assert.ok(
        confirmation.includes("2 / 2 — The rule"),
        `Expected the confirmation to name the Step confirmed at request time in: ${confirmation}`
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a /diff with no Tour explains in English and preserves the session",
  { timeout: 30_000 },
  async () => {
    const root = workspace({});
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.waitForBlocks(1);
      // The one command list is announced on every session, a workspace with
      // no Tour included: /diff is announced beside /next and /prev, and the
      // command still answers with its explanation below.
      await host.waitForCommandUpdates(1);
      assert.deepEqual(
        host.commandUpdates[0].map(command => command.name),
        [ "next", "prev", "diff" ],
        "the no-Tour session announces the same one list"
      );
      const type = (text: string) =>
        host.connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text }]
        });

      const answered = await type("/diff");
      assert.equal(answered.stopReason, "end_turn");
      await host.waitForBlocks(2);
      assert.equal(
        host.blocks[1],
        "No Tour is selected in this workspace, so there is no diff to open.",
        "the explanation is English and names the cause"
      );
      assert.deepEqual(launched, [], "nothing was launched");

      // The session is preserved: the same command answers again, and the
      // session was never closed or answered with a request error.
      await type("/diff");
      await host.waitForBlocks(3);
      assert.equal(host.blocks[2], host.blocks[1], "the session still answers, the same way");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a /diff on a Step that compares nothing explains in English and preserves the session",
  { timeout: 30_000 },
  async () => {
    const { root } = modifiedChangesWorkspace();
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const session = await openSession(host, root);
      // The session opens on Step 1, which compares nothing.
      await host.waitForBlocks(1);
      const answered = await host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "/diff" }]
      });
      assert.equal(answered.stopReason, "end_turn");
      await host.waitForBlocks(2);
      assert.equal(
        host.blocks[1],
        "Step 1 of this Tour compares nothing: there is no diff to open.",
        "the explanation names the Step and the cause"
      );
      assert.deepEqual(launched, [], "nothing was launched");

      // The session is preserved: the reader can still move to the diff Step.
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(3);
      assert.ok(
        host.blocks[2].startsWith("## 2 / 2 — The rule"),
        `Expected the session to keep reading after the explanation in:\n${host.blocks[2]}`
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a /diff on an unreadable commit explains in English and launches nothing",
  { timeout: 30_000 },
  async () => {
    const { root, ref } = modifiedChangesWorkspace();
    // The Tour declares a base commit this repository does not hold.
    writeFileSync(
      path.join(root, ".tours", "changes.tour"),
      JSON.stringify({
        title: "Changes",
        baseRef: "0123456789012345678901234567890123456789",
        ref,
        steps: [
          {
            title: "The rule",
            description: "The rule changed.",
            file: "src/example.ts",
            display: "diff",
            line: 2
          }
        ]
      })
    );
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.waitForBlocks(1);
      await host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "/diff" }]
      });
      await host.waitForBlocks(2);
      const explanation = host.blocks[1];
      assert.ok(
        explanation.includes("is unavailable"),
        `Expected the cause named in: ${explanation}`
      );
      assert.ok(
        explanation.includes("0123456789012345678901234567890123456789"),
        `Expected the unreadable commit named in: ${explanation}`
      );
      assert.deepEqual(launched, [], "an unreadable commit launches nothing");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a /diff on a machine without the editor explains in English and launches nothing",
  { timeout: 30_000 },
  async () => {
    const { root } = modifiedChangesWorkspace();
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => false,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(2);
      await host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "/diff" }]
      });
      await host.waitForBlocks(3);
      assert.equal(
        host.blocks[2],
        ZED_UNAVAILABLE_MESSAGE,
        "the explanation is the one a machine without the editor reads"
      );
      assert.deepEqual(launched, [], "an editor that is not there opens nothing");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a /diff whose launch fails explains in English and preserves the session",
  { timeout: 30_000 },
  async () => {
    const { root } = modifiedChangesWorkspace();
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: {
          spawn: async () => {
            throw new Error("boom");
          }
        }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(2);
      const answered = await host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "/diff" }]
      });
      assert.equal(answered.stopReason, "end_turn", "a failed launch is not a request error");
      await host.waitForBlocks(3);
      assert.ok(
        host.blocks[2].includes("The diff opening failed: boom"),
        `Expected the failure explained in: ${host.blocks[2]}`
      );

      // The session is preserved: the reader can still move afterwards.
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "0"
      });
      await host.waitForBlocks(4);
      assert.ok(
        host.blocks[3].startsWith("## 1 / 2 — Introduction"),
        `Expected the session to keep reading after the failure in:\n${host.blocks[3]}`
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "only the exact /diff command is handled locally; ordinary questions still reach the agent",
  { timeout: 30_000 },
  async () => {
    const { root } = modifiedChangesWorkspace();
    const launched: string[][] = [];
    const questions: StepQuestion[] = [];
    const host = connect({
      conversation: {
        ask: async question => {
          questions.push(question);
          return "An answer to an ordinary question.";
        }
      },
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(2);
      const type = (text: string) =>
        host.connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text }]
        });

      // Not the exact command: an ordinary question, answered by the agent.
      await type("/diff please");
      await host.waitForBlocks(3);
      assert.equal(questions.length, 1, "the words reach the conversation");
      assert.equal(questions[0].text, "/diff please", "in the reader's own words");
      assert.deepEqual(launched, [], "a question launches nothing");
      assert.equal(host.blocks[2], "An answer to an ordinary question.");

      // The exact command: handled locally, no model call.
      await type("/diff");
      await host.waitForBlocks(4);
      assert.equal(questions.length, 1, "the exact command never reaches the conversation");
      assert.equal(launched.length, 1, "the exact command launches the diff");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

/**
 * The Git cases of `/diff` (spec #439, ticket #443), driven through the Host
 * ACP seam against real repositories: a rename, a creation, a deletion, a
 * divergent local file, and a side neither commit holds. Every case reads the
 * launched argv back and reads the two sides back from the mirror.
 */

/** Types /diff on the Step the session opened on and reads what came back. */
async function typeDiffOnOpeningStep(host: ReturnType<typeof connect>, root: string) {
  const session = await openSession(host, root);
  await host.waitForBlocks(1);
  const answered = await host.connection.agent.request(acp.methods.agent.session.prompt, {
    sessionId: session.sessionId,
    prompt: [{ type: "text", text: "/diff" }]
  });
  assert.equal(answered.stopReason, "end_turn");
  await host.waitForBlocks(2);
  return host.blocks[1];
}

test(
  "/diff opens a rename with the base side under its old name and the arrival side under its new one",
  { timeout: 30_000 },
  async () => {
    const { root, baseRef, ref } = changesWorkspace(
      (root, git) => {
        git("mv", "src/example.ts", "src/renamed.ts");
        writeFileSync(path.join(root, "src", "renamed.ts"), "const alpha = 1;\nconst beta = 22;\n");
      },
      [
        {
          title: "The rename",
          description: "The file moved.",
          file: "src/renamed.ts",
          baseFile: "src/example.ts",
          display: "diff",
          line: 2
        }
      ]
    );
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const confirmation = await typeDiffOnOpeningStep(host, root);
      assert.equal(launched.length, 1, "one command, one launch");
      const pair = baseRef.slice(0, 7) + ".." + ref.slice(0, 7);
      const basePath = launched[0][3];
      const arrival = launched[0][4];
      assert.ok(
        basePath.endsWith(path.join(pair, "base", "src", "example.ts")),
        `Expected the base side under its old name in: ${basePath}`
      );
      assert.ok(
        arrival.endsWith(path.join(pair, "arrival", "src", "renamed.ts") + ":2"),
        `Expected the arrival side under its new name, at the Step's line, in: ${arrival}`
      );
      assert.equal(readFileSync(basePath, "utf8"), "const alpha = 1;\nconst beta = 2;\n");
      assert.equal(
        readFileSync(arrival.slice(0, -2), "utf8"),
        "const alpha = 1;\nconst beta = 22;\n"
      );
      assert.ok(
        confirmation.includes("src/renamed.ts:2"),
        `Expected the arrival file named in: ${confirmation}`
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "/diff opens a creation with an empty base side and the arrival commit's bytes",
  { timeout: 30_000 },
  async () => {
    const { root } = changesWorkspace(
      root => {
        writeFileSync(path.join(root, "src", "created.ts"), "export const created = true;\n");
      },
      [
        {
          title: "The new module",
          description: "A module was added.",
          file: "src/created.ts",
          display: "diff",
          line: 1
        }
      ]
    );
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const confirmation = await typeDiffOnOpeningStep(host, root);
      assert.equal(launched.length, 1, "one command, one launch");
      const basePath = launched[0][3];
      const arrival = launched[0][4];
      // The base commit confirmed the file absent: the left side is the empty
      // document ADR 0018 gives a creation, not a fabricated one.
      assert.equal(readFileSync(basePath, "utf8"), "", "the base side is the empty document");
      assert.equal(
        readFileSync(arrival.slice(0, -2), "utf8"),
        "export const created = true;\n",
        "the arrival side is the arrival commit's bytes"
      );
      assert.ok(
        confirmation.includes("created in the arrival commit"),
        `Expected the creation named in: ${confirmation}`
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "/diff opens a deletion with the base commit's bytes and an empty arrival side",
  { timeout: 30_000 },
  async () => {
    const { root } = changesWorkspace(
      (root, git) => {
        git("rm", "-q", "src/example.ts");
      },
      [
        {
          title: "The rule",
          description: "The rule is gone.",
          file: "src/example.ts",
          display: "diff",
          line: 2
        }
      ]
    );
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const confirmation = await typeDiffOnOpeningStep(host, root);
      assert.equal(launched.length, 1, "one command, one launch");
      const basePath = launched[0][3];
      const arrival = launched[0][4];
      assert.equal(
        readFileSync(basePath, "utf8"),
        "const alpha = 1;\nconst beta = 2;\n",
        "the base side is the base commit's bytes"
      );
      assert.equal(
        readFileSync(arrival.slice(0, arrival.lastIndexOf(":")), "utf8"),
        "",
        "the arrival side is the empty document ADR 0018 gives a deletion"
      );
      assert.ok(
        confirmation.includes("absent from the arrival commit"),
        `Expected the deletion named in: ${confirmation}`
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "/diff compares the Tour's commits even when the local file has diverged",
  { timeout: 30_000 },
  async () => {
    const { root } = modifiedChangesWorkspace();
    // The worktree moves on after the arrival commit: the comparison must still
    // read the commits, never the worktree (ADR 0018, ADR 0043).
    writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 999;\n");
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(2);
      await host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "/diff" }]
      });
      await host.waitForBlocks(3);

      assert.equal(launched.length, 1, "one command, one launch");
      const basePath = launched[0][3];
      const arrival = launched[0][4];
      assert.equal(
        readFileSync(basePath, "utf8"),
        "const alpha = 1;\nconst beta = 2;\n",
        "the base side is the base commit, not the diverged worktree"
      );
      assert.equal(
        readFileSync(arrival.slice(0, -2), "utf8"),
        "const alpha = 1;\nconst beta = 22;\n",
        "the arrival side is the arrival commit, not the diverged worktree"
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "/diff on a file neither commit holds explains in English and launches nothing",
  { timeout: 30_000 },
  async () => {
    const { root } = changesWorkspace(
      root => {
        writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 1;\nconst beta = 22;\n");
      },
      [
        {
          title: "The ghost",
          description: "A file that is nowhere.",
          file: "src/none.ts",
          display: "diff",
          line: 1
        }
      ]
    );
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const explanation = await typeDiffOnOpeningStep(host, root);
      assert.ok(
        explanation.includes("is unavailable"),
        `Expected the cause named in: ${explanation}`
      );
      assert.ok(explanation.includes("src/none.ts"), `Expected the file named in: ${explanation}`);
      assert.deepEqual(launched, [], "a comparison with no side launches nothing");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a launched diff keeps its mirror until the Tour closes, and a later /diff purges nothing an editor may be reading",
  { timeout: 30_000 },
  async () => {
    // A real repository with two diff Steps over two files, so each /diff
    // materialises a mirror of its own.
    const { root } = changesWorkspace(
      root => {
        writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 2;\n");
        writeFileSync(path.join(root, "src", "other.ts"), "const other = 2;\n");
      },
      [
        { title: "The first", description: "One.", file: "src/example.ts", display: "diff", line: 1 },
        { title: "The second", description: "Two.", file: "src/other.ts", display: "diff", line: 1 }
      ],
      { "src/example.ts": "const alpha = 1;\n", "src/other.ts": "const other = 1;\n" }
    );
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.waitForBlocks(1);
      const type = () =>
        host.connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "/diff" }]
        });

      await type();
      await host.waitForBlocks(2);
      const firstArrival = launched[0][4].slice(0, -2);
      assert.ok(
        existsSync(firstArrival),
        "a launched mirror stays on disk for the editor to read after the launch"
      );

      // A later /diff on another Step materialises its own mirror and purges
      // nothing: the façade purges at session/new and session/close, never
      // under a mirror an editor may still be reading (ADR 0048).
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(3);
      await type();
      await host.waitForBlocks(4);
      assert.equal(launched.length, 2, "two commands, two launches");
      assert.ok(
        existsSync(firstArrival),
        "a later /diff does not delete a mirror an editor may still be reading"
      );
      const secondArrival = launched[1][4].slice(0, -2);
      assert.ok(existsSync(secondArrival), "the second mirror is there too");

      // The close purges both, as ADR 0048 decides.
      await host.connection.agent.request(acp.methods.agent.session.close, {
        sessionId: session.sessionId
      });
      assert.equal(existsSync(firstArrival), false, "the close purges the first mirror");
      assert.equal(existsSync(secondArrival), false, "and the second");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);
