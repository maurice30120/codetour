import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { AgentProfile } from "codetour-agent-management";
import { ReadingSessionManager } from "../readingSession";
import { discoverWorkspaceTours } from "../workspaceTours";
import { createCodeTourAppServer } from "./server";
import { createMcpAppConversation, type McpAppConversation } from "./conversation";
import {
  createMcpAppReviewComments,
  createReviewCommentStore,
  reviewCommentsPath,
  type McpAppReviewComments
} from "./reviewComments";
import { workspace } from "../../test/acpHost";
import { processAlive, recordsOf } from "../../test/fakeAgentJournal";

/**
 * Ticket #469 — review comments on the MCP App reader, asserted on the wire a
 * reader and its agent observe.
 *
 * The server is the production `createCodeTourAppServer` driven by the official
 * MCP client over a linked in-memory transport; the store is the production
 * Core retention wired to the workspace's own Git directory; the agent that
 * answers an explicit analysis is the repository's deterministic fake ACP agent
 * behind the real Agent Controller. Reading and writing comments must start no
 * agent at all; only the explicit analysis action sends anything, and what is
 * asserted is what the agent was really sent (spec #457 testing decision 2,
 * ADR 0027, ADR 0042, ADR 0043).
 */

/** The fake ACP agent the package ships as its test double, as a real child process. */
const fakeAgent = path.join(
  path.dirname(require.resolve("codetour-agent-management")),
  "fakeAcpAgent.js"
);

/** The one Agent Profile this machine is made to hold: the fake agent. */
function fakeProfile(log: string, behavior?: string): AgentProfile {
  return {
    name: "Fake",
    rank: 0,
    entry: cwd => ({
      command: process.execPath,
      args: behavior ? [fakeAgent, log, behavior] : [fakeAgent, log],
      cwd
    })
  };
}

/** The UI metadata of a discovered tool, as the contract asserts it. */
interface ToolUiMeta {
  visibility?: string[];
  resourceUri?: string;
  entrypoints?: unknown;
}

function uiMetaOf(tool: { _meta?: unknown }): ToolUiMeta {
  return (tool._meta as { ui?: ToolUiMeta } | undefined)?.ui ?? {};
}

/** The text blocks of one prompt the agent was sent, as one string per block. */
function promptBlocksOf(log: string): string[][] {
  return recordsOf(log)
    .filter(record => record.method === "session/prompt")
    .map(record => {
      const prompt = (record.params as { prompt?: { type: string; text?: string }[] } | undefined)?.prompt ?? [];
      return prompt.flatMap(block => (block.type === "text" && block.text !== undefined ? [block.text] : []));
    });
}

/** How many sessions the agent opened, probes included. */
function sessionsOpened(log: string): number {
  return recordsOf(log).filter(record => record.method === "session/new").length;
}

/** The process ids the fake agent announced, oldest first — one per launch. */
function launches(log: string): number[] {
  return recordsOf(log)
    .filter(record => record.method === "agent-process")
    .map(record => record.pid as number);
}

/** The fragments the fake agent emitted, oldest first. */
function chunksOf(log: string): string[] {
  return recordsOf(log)
    .filter(record => record.method === "agent_message_chunk")
    .map(record => record.content as string);
}

/** Waits until `condition` holds, so a released process never races the assertion. */
async function waitUntil(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!condition() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(condition(), what);
}

/** One git command in a fixture workspace, as the #468 contract fixtures run them. */
function git(root: string, ...args: string[]): string {
  const env = { ...process.env };
  // The fixture's repo-local identity is authoritative, even when a runner or
  // developer shell exports empty author/committer variables.
  for (const name of [
    "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"
  ]) {
    delete env[name];
  }
  // An explicit identity also covers a fixture with no repo-local config.
  return execFileSync("git", [
    "-c", "user.name=CodeTour tests",
    "-c", "user.email=codetour-tests@example.invalid",
    ...args
  ], { cwd: root, env, encoding: "utf8" }).trim();
}

/**
 * A Step's code, longer than one Context Window, so a test can tell what the
 * agent was sent from what the workspace holds: the window is 100 lines centred
 * on the anchor, and this file has 140.
 */
const SOURCE = Array.from({ length: 140 }, (_, index) => `const value${index + 1} = ${index + 1};`).join("\n");

const DESCRIPTION = "The pipeline reads one row at a time.";

const ARCHITECTURE = {
  title: "Architecture",
  steps: [
    { title: "Reading", description: DESCRIPTION, file: "src/pipeline.ts", line: 70 },
    { title: "Writing", description: "The other half.", file: "src/pipeline.ts", line: 120 }
  ]
};

/** A workspace holding the given Tours and the file they comment on. */
function fixture(tours: Record<string, unknown> = { "architecture.tour": ARCHITECTURE }, source: string = SOURCE): string {
  const root = workspace(tours);
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "pipeline.ts"), source);
  return root;
}

/** A review comment, as the wire carries it. */
interface CommentShape {
  id?: string;
  body?: string;
  createdAt?: string;
  target?: {
    tourId?: string;
    stepIndex?: number;
    file?: string;
    line?: number;
    endLine?: number;
    comparison?: { baseFile?: string; baseRef?: string; file?: string; ref?: string };
  };
}

interface CommentsShape {
  sessionId?: string;
  revision?: number;
  comments?: CommentShape[];
  comment?: CommentShape;
}

interface ConversationShape {
  exchanges?: Array<{
    question?: string;
    answer?: string;
    pending?: boolean;
    interrupted?: boolean;
    failed?: boolean;
  }>;
  responding?: boolean;
}

interface AskShape {
  sessionId?: string;
  revision?: number;
  conversation?: ConversationShape;
}

function shapeOf(result: { structuredContent?: unknown }): CommentsShape & AskShape {
  return (result.structuredContent ?? {}) as CommentsShape & AskShape;
}

/** One reading of a workspace: what a test opens, annotates, asks and closes. */
interface ReviewReading {
  root: string;
  log: string;
  manager: ReadingSessionManager;
  conversation: McpAppConversation;
  review: McpAppReviewComments;
  client: Client;
  sessionId: string;
  tourId: string;
  /** Lists the selected Step's review comments, as the View's read does. */
  list(): Promise<CommentShape[]>;
  /** Creates one comment on the displayed target, as the View's annotate action does. */
  add(body: string, line?: number, endLine?: number, revision?: number): Promise<{ result: Awaited<ReturnType<Client["callTool"]>>; shape: CommentsShape & AskShape }>;
  /** The explicit action: sends the selected comments for analysis. */
  reviewAsk(commentIds: string[], question?: string, revision?: number): Promise<{ result: Awaited<ReturnType<Client["callTool"]>>; shape: CommentsShape & AskShape }>;
  /** Fetches the current reading, as the View's own data fetch does. */
  reading(): Promise<{ selectedIndex?: number; revision?: number }>;
  /** Navigates to a Step, as the View's selectors do. */
  selectStep(stepIndex: number): Promise<{ selectedIndex?: number; revision?: number }>;
  /** Stops the answer in flight, as the View's Stop action does. */
  stop(revision?: number): Promise<AskShape>;
  /** Explicitly disposes the reading session and its technical reader. */
  close(): Promise<{ closed?: boolean }>;
  cleanup(): Promise<void>;
}

/**
 * A reading session on `root`, served by the fake ACP agent as this machine's
 * one Agent Profile — the real reading-session manager, the real conversation
 * composition, the real Core review-comment store wired to the workspace's own
 * Git directory, and a real child process answering.
 */
async function reading(
  options: {
    behavior?: string;
    root?: string;
    manager?: ReadingSessionManager;
    profile?: AgentProfile;
  } = {}
): Promise<ReviewReading> {
  const root = options.root ?? fixture();
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-review-agent-"));
  const log = path.join(agentHome, "agent.log");
  const manager = options.manager ?? new ReadingSessionManager();
  const conversation = createMcpAppConversation({
    profiles: [options.profile ?? fakeProfile(log, options.behavior)]
  });
  const review = createMcpAppReviewComments({ conversation, store: createReviewCommentStore() });
  const previousWorkspace = process.env.CODETOUR_WORKSPACE;
  process.env.CODETOUR_WORKSPACE = root;
  const server = createCodeTourAppServer({
    loadReaderHtml: async () => "<!doctype html><title>CodeTour MCP App</title>",
    readingSessions: manager,
    conversation,
    reviewComments: review
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mcp-app-review-test", version: "0.1.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  const opened = await client.callTool({ name: "show_codetour", arguments: {} });
  assert.notEqual(opened.isError, true);
  const sessionId = (opened.structuredContent as { sessionId?: string } | undefined)?.sessionId;
  assert.ok(sessionId, "the minimal opening returned a session identity");
  const initial = await client.callTool({ name: "codetour_reading", arguments: { sessionId } });
  assert.notEqual(initial.isError, true);
  const tourId = ((initial.structuredContent ?? {}) as { selectedTourId?: string }).selectedTourId;
  assert.ok(tourId, "the reading named its selected Tour");
  let currentRevision = ((initial.structuredContent ?? {}) as { revision?: number }).revision ?? 0;

  return {
    root,
    log,
    manager,
    conversation,
    review,
    client,
    sessionId,
    tourId,
    list: async () => {
      const result = await client.callTool({ name: "codetour_review_comments", arguments: { sessionId } });
      assert.notEqual(result.isError, true, "listing the review comments succeeded");
      return shapeOf(result).comments ?? [];
    },
    add: async (body: string, line?: number, endLine?: number, revision = currentRevision) => {
      const result = await client.callTool({
        name: "codetour_review_comment",
        arguments: {
          sessionId,
          revision,
          body,
          ...(line !== undefined ? { line } : {}),
          ...(endLine !== undefined ? { endLine } : {})
        }
      });
      return { result, shape: shapeOf(result) };
    },
    reviewAsk: async (commentIds: string[], question?: string, revision = currentRevision) => {
      const result = await client.callTool({
        name: "codetour_review_ask",
        arguments: { sessionId, revision, commentIds, ...(question !== undefined ? { question } : {}) }
      });
      return { result, shape: shapeOf(result) };
    },
    reading: async () => {
      const result = await client.callTool({ name: "codetour_reading", arguments: { sessionId } });
      assert.notEqual(result.isError, true);
      const reading = (result.structuredContent ?? {}) as { selectedIndex?: number; revision?: number };
      currentRevision = reading.revision ?? currentRevision;
      return reading;
    },
    selectStep: async (stepIndex: number) => {
      const result = await client.callTool({
        name: "codetour_step",
        arguments: { sessionId, tourId, stepIndex }
      });
      assert.notEqual(result.isError, true);
      const reading = (result.structuredContent ?? {}) as { selectedIndex?: number; revision?: number };
      currentRevision = reading.revision ?? currentRevision;
      return reading;
    },
    stop: async (revision = currentRevision) => {
      const result = await client.callTool({ name: "codetour_stop", arguments: { sessionId, revision } });
      assert.notEqual(result.isError, true);
      return shapeOf(result);
    },
    close: async () => {
      const result = await client.callTool({ name: "codetour_close", arguments: { sessionId } });
      assert.notEqual(result.isError, true);
      return (result.structuredContent ?? {}) as { closed?: boolean };
    },
    cleanup: async () => {
      await client.close().catch(() => {});
      await conversation.dispose();
      if (previousWorkspace === undefined) {
        delete process.env.CODETOUR_WORKSPACE;
      } else {
        process.env.CODETOUR_WORKSPACE = previousWorkspace;
      }
      await waitUntil(
        () => !launches(log).some(pid => processAlive(pid)),
        "ending the reading left its agent process behind"
      );
      rmSync(root, { recursive: true, force: true });
      rmSync(agentHome, { recursive: true, force: true });
    }
  };
}

test("the review tools are app-only, demand an explicit reading session, and reading or writing comments starts no agent", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    const tools = (await session.client.listTools()).tools;
    for (const name of ["codetour_review_comments", "codetour_review_comment", "codetour_review_ask"]) {
      const tool = tools.find(candidate => candidate.name === name);
      assert.ok(tool, name + " is discovered");
      // App-only like every reading tool (#461): the model neither sees nor
      // calls the reader's review tools, under the #463 opt-in included.
      const ui = uiMetaOf(tool);
      assert.deepEqual(ui.visibility, ["app"], name + " stays app-only");
      assert.equal(ui.resourceUri, "ui://codetour/reader");
      assert.equal(ui.entrypoints, undefined, name + " declares no Entrypoint");
      if (name !== "codetour_review_comments") {
        assert.equal(tool.inputSchema.required?.includes("revision"), true, name + " requires the displayed revision");
      }
    }
    const listTool = tools.find(candidate => candidate.name === "codetour_review_comments");
    assert.equal(
      (listTool?.annotations as { readOnlyHint?: boolean } | undefined)?.readOnlyHint,
      true,
      "listing comments is read-only"
    );

    // Association is explicit (#464): no identity is never guessed.
    const noIdentity = await session.client.callTool({ name: "codetour_review_comments", arguments: {} });
    assert.equal(noIdentity.isError, true, "a list without a session identity is refused");
    assert.match(JSON.stringify(noIdentity), /explicit reading session/i);
    const unknown = await session.client.callTool({
      name: "codetour_review_comment",
      arguments: { sessionId: "file:///never-opened", revision: 0, body: "No session." }
    });
    assert.equal(unknown.isError, true, "an identity the server does not hold is refused");
    const noRevision = await session.client.callTool({
      name: "codetour_review_comment",
      arguments: { sessionId: session.sessionId, body: "No displayed revision." }
    });
    assert.equal(noRevision.isError, true, "a comment without its displayed revision is refused");
    assert.match(JSON.stringify(noRevision), /revision/i);
    const analysisNoRevision = await session.client.callTool({
      name: "codetour_review_ask",
      arguments: { sessionId: session.sessionId, commentIds: [] }
    });
    assert.equal(analysisNoRevision.isError, true, "an analysis without its displayed revision is refused");

    // Reading and writing comments is model-free: no probe, no agent process.
    const created = await session.add("This loop looks quadratic.");
    assert.notEqual(created.result.isError, true);
    const listed = await session.list();
    assert.equal(listed.length, 1);
    assert.deepEqual(recordsOf(session.log), [], "annotating and listing start no probe and no agent process");
  } finally {
    await session.cleanup();
  }
});

test("a review comment delayed from the displayed revision cannot attach to the newly selected Step", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    const before = await session.reading();
    const moved = await session.selectStep(1);
    assert.equal(moved.selectedIndex, 1);
    assert.ok((moved.revision ?? 0) > (before.revision ?? 0));

    const delayed = await session.client.callTool({
      name: "codetour_review_comment",
      arguments: {
        sessionId: session.sessionId,
        revision: before.revision,
        body: "Comment initiated on A"
      }
    });
    const shape = shapeOf(delayed);
    const listed = await session.list();
    assert.equal(
      delayed.isError,
      true,
      `a stale-revision comment must be refused before attaching to B; result=${JSON.stringify(shape)}; B comments=${JSON.stringify(listed)}`
    );
    assert.match(JSON.stringify(delayed), /revision|reading moved/i);
    assert.deepEqual(listed, [], "no comment may be written on B");
    assert.equal((await session.reading()).selectedIndex, 1, "the refusal leaves B selected");
  } finally {
    await session.cleanup();
  }
});

test("a delayed analysis never sends A's own comment identities through B's Step Context", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    const before = await session.reading();
    const created = await session.client.callTool({
      name: "codetour_review_comment",
      arguments: { sessionId: session.sessionId, revision: before.revision, body: "A's own comment" }
    });
    assert.notEqual(created.isError, true);
    const commentId = shapeOf(created).comment?.id;
    assert.ok(commentId);
    await session.selectStep(1);

    const delayed = await session.client.callTool({
      name: "codetour_review_ask",
      arguments: {
        sessionId: session.sessionId,
        revision: before.revision,
        commentIds: [commentId],
        question: "Analyze A after moving to B"
      }
    });
    // The starting tree already refuses this narrower A-id path in review.ask
    // target validation. The revision guard must preserve that refusal; the
    // separate stale-revision repro above proves the missing guard for a
    // request whose ids are valid on the newly selected Step.
    assert.equal(delayed.isError, true);
    assert.deepEqual(promptBlocksOf(session.log), [], "A's comment and B's context are never sent together");
  } finally {
    await session.cleanup();
  }
});

test("a review analysis carrying an old displayed revision cannot analyze the newly selected Step", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    const before = await session.reading();
    const moved = await session.selectStep(1);
    assert.equal(moved.selectedIndex, 1);

    // B has a valid retained comment. A request labeled with A's older
    // revision must be refused before this comment and B's Step Context are
    // sent, even though the comment itself passes the current-Step validation.
    const created = await session.client.callTool({
      name: "codetour_review_comment",
      arguments: {
        sessionId: session.sessionId,
        revision: moved.revision,
        body: "Comment retained on B"
      }
    });
    assert.notEqual(created.isError, true);
    const commentId = shapeOf(created).comment?.id;
    assert.ok(commentId, "the B comment has an identity");

    const delayed = await session.client.callTool({
      name: "codetour_review_ask",
      arguments: {
        sessionId: session.sessionId,
        revision: before.revision,
        commentIds: [commentId],
        question: "Analyze the comment from the old display"
      }
    });
    const prompts = promptBlocksOf(session.log);
    assert.equal(
      delayed.isError,
      true,
      `a stale-revision analysis must be refused before sending B; result=${JSON.stringify(shapeOf(delayed))}; prompts=${JSON.stringify(prompts)}`
    );
    assert.match(JSON.stringify(delayed), /revision|reading moved/i);
    assert.deepEqual(prompts, [], "neither B's comment nor its Step Context may reach the agent");
    assert.equal((await session.list()).length, 1, "the refusal preserves B's retained comment");
  } finally {
    await session.cleanup();
  }
});

test("a comment attaches to the displayed Step's target and is reread after the reader reopens", { timeout: 60_000 }, async () => {
  const session = await reading();
  const root = session.root;
  const previousWorkspace = process.env.CODETOUR_WORKSPACE;
  try {
    // The displayed target of the first Step: its file and its resolved Tour
    // Anchor line, exactly as the reading displays them (#468).
    const created = await session.add("This loop looks quadratic.");
    assert.notEqual(created.result.isError, true);
    const comment = created.shape.comment;
    assert.ok(comment?.id, "the created comment carries its identity");
    assert.equal(comment?.body, "This loop looks quadratic.");
    assert.deepEqual(comment?.target, {
      tourId: session.tourId,
      stepIndex: 0,
      file: "src/pipeline.ts",
      line: 70
    });

    // A reader-named range attaches as given.
    const ranged = await session.add("Should this be a separate function?", 88, 92);
    assert.notEqual(ranged.result.isError, true);
    assert.deepEqual(ranged.shape.comment?.target, {
      tourId: session.tourId,
      stepIndex: 0,
      file: "src/pipeline.ts",
      line: 88,
      endLine: 92
    });

    // The comments attach to this Step alone: the other Step of the same Tour,
    // annotating the same file, holds none of them.
    assert.equal((await session.list()).length, 2);
    await session.selectStep(1);
    assert.deepEqual(await session.list(), [], "the other Step holds no comment of this one");
    const otherStep = await session.add("A comment on the second Step.");
    assert.equal(otherStep.shape.comment?.target?.stepIndex, 1);
    assert.equal(otherStep.shape.comment?.target?.line, 120);
    await session.selectStep(0);
    assert.equal((await session.list()).length, 2, "coming back finds this Step's comments");

    // An empty body is refused, and nothing is written.
    const refused = await session.add("   ");
    assert.equal(refused.result.isError, true, "an empty comment is refused");
    assert.equal((await session.list()).length, 2);

    // Reopening the reader — a closed session, a fresh manager, a fresh store
    // and a fresh server over the same workspace — rereads the comments from
    // the Core retention, not from process memory.
    await session.close();
    const manager = new ReadingSessionManager();
    const conversation = createMcpAppConversation({ profiles: [fakeProfile(session.log)] });
    const review = createMcpAppReviewComments({ conversation, store: createReviewCommentStore() });
    process.env.CODETOUR_WORKSPACE = root;
    const server = createCodeTourAppServer({
      loadReaderHtml: async () => "<!doctype html><title>CodeTour MCP App</title>",
      readingSessions: manager,
      conversation,
      reviewComments: review
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "mcp-app-review-reopen-test", version: "0.1.0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const reopened = await client.callTool({ name: "show_codetour", arguments: {} });
      const reopenedId = (reopened.structuredContent as { sessionId?: string }).sessionId!;
      assert.notEqual(reopenedId, session.sessionId, "a reopening starts a new reading session");
      const listed = await client.callTool({
        name: "codetour_review_comments",
        arguments: { sessionId: reopenedId }
      });
      assert.notEqual(listed.isError, true);
      const comments = shapeOf(listed).comments ?? [];
      assert.deepEqual(
        comments.map(c => c.body),
        ["This loop looks quadratic.", "Should this be a separate function?"],
        "the reopened reader rereads the retained comments, oldest first"
      );
      assert.deepEqual(recordsOf(session.log), [], "reopening and rereading start no agent process");
    } finally {
      await client.close().catch(() => {});
      await conversation.dispose();
    }
  } finally {
    if (previousWorkspace === undefined) {
      delete process.env.CODETOUR_WORKSPACE;
    } else {
      process.env.CODETOUR_WORKSPACE = previousWorkspace;
    }
    await session.cleanup();
  }
});

test("a diff Step's comment keeps the comparison it annotates", { timeout: 60_000 }, async () => {
  // A real Changes Tour: two commits, and a Step that displays their diff.
  const root = workspace({});
  // A clean CI runner has no ambient Git identity. Keep this committing
  // fixture self-contained without reading or writing the developer's config.
  git(root, "config", "user.name", "CodeTour CI");
  git(root, "config", "user.email", "codetour-ci@example.invalid");
  mkdirSync(path.join(root, "src"), { recursive: true });
  writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 1;\nconst beta = 2;\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const baseRef = git(root, "rev-parse", "HEAD");
  writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 1;\nconst beta = 22;\nconst gamma = 3;\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "arrival");
  const ref = git(root, "rev-parse", "HEAD");
  writeFileSync(
    path.join(root, ".tours", "changes.tour"),
    JSON.stringify({
      title: "Changes",
      baseRef,
      ref,
      steps: [{ title: "Modified", description: "The modification.", file: "src/example.ts", display: "diff", line: 2 }]
    })
  );
  const session = await reading({ root });
  try {
    const created = await session.add("This hunk drops the error handling.", 2);
    assert.notEqual(created.result.isError, true);
    assert.deepEqual(created.shape.comment?.target, {
      tourId: session.tourId,
      stepIndex: 0,
      file: "src/example.ts",
      line: 2,
      comparison: { baseFile: "src/example.ts", baseRef, file: "src/example.ts", ref }
    });
    const listed = await session.list();
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0].target?.comparison, {
      baseFile: "src/example.ts",
      baseRef,
      file: "src/example.ts",
      ref
    });
    assert.deepEqual(recordsOf(session.log), [], "annotating a diff starts no agent process");
  } finally {
    await session.cleanup();
  }
});

test("two workspaces with identical Tour ids keep their review comments apart", { timeout: 60_000 }, async () => {
  const rootA = fixture({ "architecture.tour": ARCHITECTURE }, SOURCE);
  const rootB = fixture({ "architecture.tour": ARCHITECTURE }, SOURCE.replace(/value/g, "other"));
  const previousWorkspace = process.env.CODETOUR_WORKSPACE;
  // One manager whose discovery assigns the same Tour identity in both
  // workspaces, and one store whose retention lives under each workspace's own
  // Git directory — the production wiring.
  const manager = new ReadingSessionManager({
    discover: async workspaceRoot => {
      const tours = await discoverWorkspaceTours(workspaceRoot);
      return tours.map(tour => ({ ...tour, id: "file:///identical.tour" }));
    }
  });
  const conversation = createMcpAppConversation({ profiles: [fakeProfile(path.join(os.tmpdir(), "codetour-review-two-ws.log"))] });
  const review = createMcpAppReviewComments({ conversation, store: createReviewCommentStore() });
  const server = createCodeTourAppServer({
    loadReaderHtml: async () => "<!doctype html><title>CodeTour MCP App</title>",
    readingSessions: manager,
    conversation,
    reviewComments: review
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mcp-app-review-two-workspace-test", version: "0.1.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    process.env.CODETOUR_WORKSPACE = rootA;
    const openedA = await client.callTool({ name: "show_codetour", arguments: {} });
    const sessionA = (openedA.structuredContent as { sessionId?: string }).sessionId!;
    process.env.CODETOUR_WORKSPACE = rootB;
    const openedB = await client.callTool({ name: "show_codetour", arguments: {} });
    const sessionB = (openedB.structuredContent as { sessionId?: string }).sessionId!;
    assert.notEqual(sessionA, sessionB);

    // A comment in each workspace, under the identical Tour identity.
    process.env.CODETOUR_WORKSPACE = rootA;
    const addedA = await client.callTool({
      name: "codetour_review_comment",
      arguments: { sessionId: sessionA, revision: 0, body: "Workspace A comment." }
    });
    assert.notEqual(addedA.isError, true);
    process.env.CODETOUR_WORKSPACE = rootB;
    const addedB = await client.callTool({
      name: "codetour_review_comment",
      arguments: { sessionId: sessionB, revision: 0, body: "Workspace B comment." }
    });
    assert.notEqual(addedB.isError, true);

    // Each workspace lists only its own comment, under the identical Tour id.
    process.env.CODETOUR_WORKSPACE = rootA;
    const listedA = await client.callTool({ name: "codetour_review_comments", arguments: { sessionId: sessionA } });
    assert.notEqual(listedA.isError, true);
    assert.deepEqual(shapeOf(listedA).comments?.map(c => c.body), ["Workspace A comment."], "A never sees B's comment");
    process.env.CODETOUR_WORKSPACE = rootB;
    const listedB = await client.callTool({ name: "codetour_review_comments", arguments: { sessionId: sessionB } });
    assert.notEqual(listedB.isError, true);
    assert.deepEqual(shapeOf(listedB).comments?.map(c => c.body), ["Workspace B comment."], "B never sees A's comment");

    // An identity held for one workspace is refused from the other.
    const foreign = await client.callTool({
      name: "codetour_review_comments",
      arguments: { sessionId: sessionA }
    });
    assert.equal(foreign.isError, true, "a session identity held for another workspace is refused");
  } finally {
    await client.close().catch(() => {});
    await conversation.dispose();
    if (previousWorkspace === undefined) {
      delete process.env.CODETOUR_WORKSPACE;
    } else {
      process.env.CODETOUR_WORKSPACE = previousWorkspace;
    }
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  }
});

test("only the explicit action sends the selected comments, with the Step Context, and nothing else", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    // Annotating starts nothing that could answer.
    const first = await session.add("This loop looks quadratic.");
    const second = await session.add("Should this be a separate function?", 88, 92);
    const firstId = first.shape.comment?.id!;
    const secondId = second.shape.comment?.id!;
    assert.deepEqual(recordsOf(session.log), [], "annotating starts no probe and no agent process");

    // The explicit action sends the selected comments and the relevant context.
    const asked = await session.reviewAsk([firstId], "Can this be streamlined?");
    assert.notEqual(asked.result.isError, true);
    assert.equal(asked.shape.sessionId, session.sessionId);
    const exchanges = asked.shape.conversation?.exchanges ?? [];
    assert.equal(exchanges.length, 1, "the analysis entered the Step's conversation");
    assert.equal(exchanges[0].failed, false);
    assert.equal(exchanges[0].answer, "Tour answer, part two.");

    // What the agent was really sent: the Step Context block — the description,
    // the file, the Context Window around the anchor, the Code Provenance —
    // then the demand, last, carrying the selected comment and the reader's
    // question. The unselected comment travels nowhere.
    const prompts = promptBlocksOf(session.log);
    assert.equal(prompts.length, 1, "one explicit action, one prompt");
    const firstPrompt = prompts[0];
    assert.ok(firstPrompt[0].includes("Description: " + DESCRIPTION), `Expected the Step's description in:\n${firstPrompt[0]}`);
    assert.ok(firstPrompt[0].includes("File: src/pipeline.ts"), `Expected the Step's file in:\n${firstPrompt[0]}`);
    assert.ok(firstPrompt[0].includes("const value70 = 70;"), "the anchored line travels");
    assert.ok(!firstPrompt[0].includes("const value1 = 1;"), "a line beyond the Context Window does not travel");
    assert.ok(firstPrompt[0].includes("Code provenance:"), `Expected the Code Provenance in:\n${firstPrompt[0]}`);
    const demand =
      "Analyze the selected review comments on this tour step, in the step context this session opened with.\n" +
      "\n" +
      "Selected review comments, oldest first:\n" +
      "1. src/pipeline.ts:70 — This loop looks quadratic.\n" +
      "\n" +
      "The reader asks: Can this be streamlined?";
    assert.equal(firstPrompt[firstPrompt.length - 1], demand, "the demand comes last, with the selected comment only");
    assert.ok(!firstPrompt.join("\n").includes("Should this be a separate function?"), "the unselected comment is never sent");
    assert.equal(sessionsOpened(session.log), 2, "the explicit action opens the Step's one technical session");

    // A second explicit action on the same Step sends only its demand: the
    // session already holds the conversation (ADR 0042). Checkbox order is not
    // retention order: reversing the selected identities still sends oldest first.
    const again = await session.reviewAsk([secondId, firstId]);
    assert.notEqual(again.result.isError, true);
    const all = promptBlocksOf(session.log);
    assert.equal(all.length, 2);
    assert.deepEqual(all[1], [
      "Analyze the selected review comments on this tour step, in the step context this session opened with.\n" +
        "\n" +
        "Selected review comments, oldest first:\n" +
        "1. src/pipeline.ts:70 — This loop looks quadratic.\n" +
        "2. src/pipeline.ts:88-92 — Should this be a separate function?"
    ], "a later analysis on the same Step sends only its demand");

    // Refusals send nothing: no selection, an unknown identity, or a comment
    // attached to another Step or to another target of the same Step.
    const empty = await session.reviewAsk([]);
    assert.equal(empty.result.isError, true, "an empty selection is refused");
    const unknown = await session.reviewAsk(["never-written"]);
    assert.equal(unknown.result.isError, true, "an unknown comment identity is refused");
    await session.selectStep(1);
    const otherStepComment = await session.add("A comment on the second Step.");
    await session.selectStep(0);
    const foreign = await session.reviewAsk([otherStepComment.shape.comment?.id!]);
    assert.equal(foreign.result.isError, true, "a comment attached to another Step is refused here");
    const otherTarget = createReviewCommentStore().add(session.root, {
      target: { tourId: session.tourId, stepIndex: 0, file: "src/other.ts", line: 70 },
      body: "A comment retained against another file."
    });
    const drifted = await session.reviewAsk([otherTarget.id]);
    assert.equal(drifted.result.isError, true, "a comment attached to another file is refused here");
    assert.equal(promptBlocksOf(session.log).length, 2, "no refusal reached the agent");
  } finally {
    await session.cleanup();
  }
});

test("a failed analysis preserves the comments and never enters the history a later one replays", { timeout: 60_000 }, async () => {
  // An agent that loses its connection mid-prompt.
  const session = await reading({ behavior: "exit-mid-prompt-once" });
  try {
    const first = await session.add("This loop looks quadratic.");
    const second = await session.add("Should this be a separate function?", 88, 92);
    const failed = await session.reviewAsk([first.shape.comment?.id!]);
    assert.notEqual(failed.result.isError, true, "the failure lands in the conversation, not the tool call");
    const failedExchanges = failed.shape.conversation?.exchanges ?? [];
    assert.equal(failedExchanges.length, 1);
    assert.equal(failedExchanges[0].failed, true, "the lost connection lands as a failed exchange");

    // The comments are preserved: the failure touched the conversation, never
    // the Core retention.
    const preserved = await session.list();
    assert.deepEqual(
      preserved.map(c => c.body),
      ["This loop looks quadratic.", "Should this be a separate function?"],
      "a failed analysis preserves every comment"
    );

    // The next explicit action opens a fresh session whose first message
    // carries the Step Context and no history: the failed exchange is left out.
    const next = await session.reviewAsk([second.shape.comment?.id!]);
    assert.notEqual(next.result.isError, true);
    const prompts = promptBlocksOf(session.log);
    assert.equal(prompts.length, 2);
    const reopened = prompts[1];
    assert.ok(reopened[0].includes("Description: " + DESCRIPTION), "the Step is grounded again");
    assert.equal(reopened.length, 2, "the failed exchange never enters the history");
    assert.ok(!reopened.join("\n").includes("Previous exchanges"), "no history block is reinjected");
    assert.ok(!reopened.join("\n").includes("This loop looks quadratic."), "the failed demand is not replayed");
    assert.equal(next.shape.conversation?.exchanges?.length, 2);
    assert.equal(next.shape.conversation?.exchanges?.[1]?.failed, false);
  } finally {
    await session.cleanup();
  }
});

test("an interrupted analysis preserves the comments and never enters the history a later one replays", { timeout: 60_000 }, async () => {
  // An agent whose first answer streams one fragment and then stays in flight.
  const session = await reading({ behavior: "slow-once" });
  try {
    const first = await session.add("This loop looks quadratic.");
    const second = await session.add("Should this be a separate function?", 88, 92);
    const asking = session.reviewAsk([first.shape.comment?.id!]);
    await waitUntil(() => chunksOf(session.log).includes("Working"), "the fragment never streamed");

    // The reader stops the answer in flight through the app-only tool.
    const stopped = await session.stop();
    assert.equal(stopped.conversation?.responding, false);
    const { shape } = await asking;
    assert.equal(shape.conversation?.exchanges?.[0]?.interrupted, true, "the stopped analysis is marked interrupted");

    // The comments are preserved: the interruption touched the conversation,
    // never the Core retention.
    const preserved = await session.list();
    assert.deepEqual(
      preserved.map(c => c.body),
      ["This loop looks quadratic.", "Should this be a separate function?"],
      "an interrupted analysis preserves every comment"
    );

    // The next explicit action opens a fresh session without the interrupted
    // exchange in its history.
    const next = await session.reviewAsk([second.shape.comment?.id!]);
    assert.notEqual(next.result.isError, true);
    const prompts = promptBlocksOf(session.log);
    assert.equal(prompts.length, 2);
    const reopened = prompts[1];
    assert.equal(reopened.length, 2, "the interrupted exchange never enters the history");
    assert.ok(!reopened.join("\n").includes("Previous exchanges"), "no history block is reinjected");
    assert.ok(!reopened.join("\n").includes("This loop looks quadratic."), "the interrupted demand is not replayed");
  } finally {
    await session.cleanup();
  }
});

test("the retention path falls back only for a workspace without Git metadata", () => {
  const parent = mkdtempSync(path.join(os.tmpdir(), "codetour-review-path-"));
  try {
    const plain = path.join(parent, "plain");
    mkdirSync(plain);
    assert.equal(
      reviewCommentsPath(plain),
      path.join(plain, ".tours", "review-comments.json"),
      "a workspace without Git metadata keeps comments beside its Tours"
    );

    const broken = path.join(parent, "broken");
    mkdirSync(path.join(broken, ".git"), { recursive: true });
    assert.throws(
      () => reviewCommentsPath(broken),
      /git/i,
      "a broken Git workspace is refused instead of silently moving retention to the fallback"
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
