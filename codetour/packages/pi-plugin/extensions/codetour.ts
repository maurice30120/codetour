import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  readCreations,
  selectCreated,
  summaryLines,
  tokenLine,
  tokenReading,
} from "../lib/journal.mjs";
import {
  existingTourReader,
  interactiveSession,
  readerInvocation,
  runTerminalReader,
} from "../lib/reader.mjs";

// CodeTour for Pi.
//
// The package is three surfaces:
//
//  - the `codetour-generate` skill, which makes the agent create a Tour with
//    the CodeTour CLI (`codetour create-project-tour` / `create-changes-tour`)
//    from the workspace it is in: no MCP server and no CodeTour checkout;
//  - the `codetour-write` skill, behind `/codetour-write [request]`, which
//    creates or revises a Tour, a revision previewing first and writing only
//    after the user approves that preview;
//  - this extension, which reads a Tour in this terminal (`/codetour-read`) and
//    reads the creation journal when a response settles to report, once, the
//    Tours that response created or modified and the response's token reading.
//
// The report is purely informative (DESIGN §4): it never blocks, never asks for
// a continuation, never calls a model, never writes Tour content, and never
// changes the agent's exit status. It has nothing to say when no write is
// attributed to the response. A Tour is announced, never opened: no command
// here follows a creation with a reader or a VS Code question.

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const GENERATE_SKILL = "/skill:codetour-generate";
const WRITE_SKILL = "/skill:codetour-write";

// What `/codetour` says when it is given nothing to do. Nothing is selected and
// nothing is defaulted: the user picks the form.
const USAGE =
  "CodeTour: /codetour read [tour] reads a Tour, " +
  "/codetour generate [project|changes [neutral|critical]] [request] creates one. " +
  "Also /codetour-read [tour] and /codetour-write [request].";

type RunKind = "project" | "changes";
type ReviewMode = "neutral" | "critical";

interface Launcher {
  command: string;
  args: string[];
}

interface CreationRecord {
  workspace: string;
  tourPath: string;
  tourTitle: string;
  kind: RunKind;
  action?: "created" | "revised";
  at: string;
  sessionId: string | null;
  responseId: string | null;
  host: string | null;
}

/**
 * The CLI that serves the session. `codetour --install pi` writes
 * `launcher.json` next to this file with the absolute runtime and script of the
 * installing CLI, so a stale `codetour` on PATH cannot serve an older build.
 * Without it (a checkout run by hand), PATH is the documented fallback.
 */
async function installedLauncher(): Promise<Launcher | undefined> {
  try {
    const raw = await fs.readFile(path.join(PACKAGE_ROOT, "launcher.json"), "utf8");
    const parsed = JSON.parse(raw) as { command?: unknown; args?: unknown };
    if (
      typeof parsed.command === "string" &&
      parsed.command !== "" &&
      Array.isArray(parsed.args) &&
      parsed.args.every((arg) => typeof arg === "string")
    ) {
      return { command: parsed.command, args: parsed.args as string[] };
    }
  } catch {
    // No managed launcher: PATH is the documented fallback.
  }
  return undefined;
}

/**
 * The argv words of the CLI to call: the recorded launcher when installed,
 * `codetour` from PATH otherwise. Every surface here calls a top-level
 * subcommand, and `launcher.json` records no subcommand at all.
 */
function cliWords(launcher: Launcher | undefined): string[] {
  return launcher ? [launcher.command, ...launcher.args] : ["codetour"];
}

async function realWorkspace(cwd: string): Promise<string | undefined> {
  try {
    const real = await fs.realpath(cwd);
    const stat = await fs.stat(real);
    return stat.isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

interface GenerationChoices {
  type?: RunKind;
  reviewMode?: ReviewMode;
  request: string;
}

// `/codetour generate`, `/codetour project`, `/codetour changes critical explain the
// renderer`, `/codetour generate changes neutral <phrase>`. Anything that is
// not a recognised choice word belongs to the user's request and is forwarded
// verbatim.
function parseChoices(raw: string): GenerationChoices {
  const words = raw.trim().split(/\s+/).filter(Boolean);
  let index = 0;
  if (words[0] === "generate") index = 1;
  let type: RunKind | undefined;
  const head = words[index];
  if (head === "project" || head === "changes") {
    type = head;
    index += 1;
  }
  let reviewMode: ReviewMode | undefined;
  if (type === "changes") {
    const mode = words[index];
    if (mode === "neutral" || mode === "critical") {
      reviewMode = mode;
      index += 1;
    }
  }
  return { type, reviewMode, request: words.slice(index).join(" ") };
}

function skillInvocation(
  skill: string,
  choices: {
    type?: RunKind;
    reviewMode?: ReviewMode;
    cli?: string[];
    request: string;
  }
): string {
  const parts = [skill];
  // A choice the command line did not carry is left out, so the skill asks for
  // it in free text: the extension never picks a type or a review mode for the
  // user (DESIGN §9).
  if (choices.type) parts.push(`type=${choices.type}`);
  if (choices.type === "changes" && choices.reviewMode) {
    parts.push(`reviewMode=${choices.reviewMode}`);
  }
  // The installed CLI travels as one JSON array of argv words: skill arguments
  // are free text, so a single self-delimiting token keeps a path with spaces
  // intact (DESIGN §9). Without a recorded launcher the skill uses PATH.
  if (choices.cli) parts.push(`codetour-cli=${JSON.stringify(choices.cli)}`);
  if (choices.request) parts.push(`request=${choices.request}`);
  return parts.join(" ");
}

/** The Tour title a read command names, without the quotes it was typed with. */
function tourTitle(raw: string): string {
  return raw.trim().replace(/^(["'])(.*)\1$/, "$2");
}

/** The usage of the assistant messages of the last agent run of the response. */
function responseUsages(event: { messages?: unknown } | undefined): unknown[] {
  const messages = Array.isArray(event?.messages) ? event.messages : [];
  return messages
    .filter((message: any) => message?.role === "assistant")
    .map((message: any) => message.usage);
}

/**
 * Fallback reading of the same response from the session entries, used when
 * `agent_end` delivered no message. It cannot be bounded exactly, so the
 * reading is reported as approximate.
 */
function sessionUsages(ctx: ExtensionContext, since: number): unknown[] {
  const entries =
    typeof ctx.sessionManager?.getEntries === "function" ? ctx.sessionManager.getEntries() : [];
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((entry: any) => entry?.type === "message" && entry.role === "assistant")
    .filter((entry: any) => {
      const at = Date.parse(entry.timestamp);
      return !Number.isFinite(at) || at >= since;
    })
    .map((entry: any) => entry.usage);
}

interface DiscoveredTour {
  id: string;
  title: string;
}

/**
 * Read one Tour in this terminal: resolve it by title, or pick it from the list
 * when the workspace holds several. No Tour is an error the caller reports; a
 * cancelled pick reads nothing.
 */
async function readTour(pi: ExtensionAPI, ctx: ExtensionContext, title: string) {
  const words = cliWords(await installedLauncher());
  const cli = { command: words[0], args: words.slice(1) };
  const workspace = await realWorkspace(ctx.cwd);
  if (!workspace) throw new Error(`${ctx.cwd} is not a usable workspace.`);

  const resolve = async (args: string[]) => {
    const invocation = readerInvocation(cli, args, workspace);
    const result = await pi.exec(invocation.command, invocation.args, { cwd: workspace });
    if (result.code !== 0) throw new Error(result.stderr.trim() || `CLI exited with code ${result.code}.`);
    return JSON.parse(result.stdout);
  };

  let selected: DiscoveredTour;
  if (title) {
    selected = await resolve([`--internal-resolve-tour=${title}`]);
  } else {
    const tours: DiscoveredTour[] = await resolve(["--internal-list-tours"]);
    if (tours.length === 0) {
      throw new Error(
        "No CodeTours found in this workspace. Create one with /codetour-write."
      );
    }
    const labels = tours.map((tour, index) => `${index + 1}. ${tour.title}`);
    const choice = tours.length === 1 ? labels[0] : await ctx.ui.select("Select a CodeTour", labels);
    if (choice === undefined) return;
    selected = tours[labels.indexOf(choice)];
    if (!selected) throw new Error("Invalid Tour selection.");
  }

  const { plan, command } = existingTourReader(selected.id, cli, workspace);
  const play = () => runTerminalReader(plan, command);
  const outcome = ctx.hasUI && interactiveSession()
    ? await ctx.ui.custom<Awaited<ReturnType<typeof play>>>(async (tui, _theme, _keys, done) => {
        tui.stop();
        let result;
        try {
          result = await play();
        } finally {
          tui.start();
          tui.requestRender(true);
        }
        done(result);
        return { render: () => [], invalidate: () => {} };
      })
    : await runTerminalReader(plan, command, { isInteractive: () => false });
  if (outcome.degraded) {
    ctx.ui.notify(`CodeTour: ${outcome.reason} From the workspace root (${workspace}), run: ${command}`, "warning");
  } else if (outcome.exitCode !== 0) {
    ctx.ui.notify(`CodeTour: the reader ended (${outcome.signal || outcome.exitCode}).`, "warning");
  }
}

export default function codetourPlugin(pi: ExtensionAPI) {
  // The response window of DESIGN §4: `agent_start` opens it and
  // `agent_settled` closes it. Pi exposes no response identity (#323 recon
  // §5.c), so the boundary is this instant, compared with the journal
  // records' own `at`.
  let responseStart: number | undefined;
  // The usage of the last run's assistant messages, and how many starts and
  // ends the response contained. Either can repeat or be missing on recovery.
  let runUsages: unknown[] = [];
  let runCount = 0;
  let runStarts = 0;

  // Observability must not become a chorus: one report per response window,
  // whatever the host re-emits.
  const reportedResponses = new Set<number>();

  /**
   * The end-of-response report: the Tours this response created or modified,
   * then its single token reading. Silent when no write is attributed.
   */
  async function reportResponse(
    ctx: ExtensionContext,
    written: CreationRecord[],
    windowStart: number
  ): Promise<void> {
    for (const line of summaryLines(written)) {
      ctx.ui.notify(line, "info");
    }
    // The reading is exact only when it covers the whole response: a single
    // run, whose messages `agent_end` delivered. A repeated run (retry,
    // compaction retry, queued follow-up) leaves only the last one, and the
    // session entries cannot be bounded to the response at all, so both are
    // labelled approximate.
    const fromRun = runUsages.length > 0;
    const usages = fromRun ? runUsages : sessionUsages(ctx, windowStart);
    const approximate = !fromRun || runCount !== 1 || runStarts !== 1;
    ctx.ui.notify(tokenLine(tokenReading(usages, { approximate })), "info");
  }

  // The window opens at the first run of the response, so a retry or a queued
  // follow-up does not hide the creations of the runs before it.
  pi.on("agent_start", () => {
    if (responseStart === undefined) {
      responseStart = Date.now();
      runCount = 0;
      runStarts = 0;
    }
    runStarts += 1;
    runUsages = [];
  });

  pi.on("agent_end", (event) => {
    runCount += 1;
    runUsages = responseUsages(event);
  });

  // `agent_settled` is Pi's final, notification-only boundary: it cannot ask
  // for a continuation, it fires once per settled response, and it is emitted
  // in print mode too. Nothing below returns a value.
  pi.on("agent_settled", async (event, ctx) => {
    const start = responseStart;
    responseStart = undefined;
    if (event?.aborted === true || start === undefined) return;
    if (reportedResponses.has(start)) return;
    reportedResponses.add(start);
    try {
      const workspace = await realWorkspace(ctx.cwd);
      if (!workspace) return;
      const { records } = await readCreations(workspace);
      const written = selectCreated(records, {
        workspace,
        sessionId: ctx.sessionManager.getSessionId(),
        since: start,
        now: Date.now(),
      }) as CreationRecord[];
      if (written.length === 0) return;
      await reportResponse(ctx, written, start);
    } catch {
      // The journal is observability only: a reading failure is never a
      // response failure and never a Tour to report.
    }
  });

  pi.registerCommand("codetour", {
    description:
      "Read an existing CodeTour (/codetour read [tour]) or generate one (/codetour generate ...)",
    handler: async (rawArgs, ctx) => {
      const input = rawArgs.trim();
      if (!input) {
        ctx.ui.notify(USAGE, "info");
        return;
      }
      if (/^read(?:\s|$)/.test(input)) {
        await readCommand(ctx, input.slice(4));
        return;
      }
      // `/codetour generate`, `/codetour project`, `/codetour changes critical
      // explain the renderer`: whatever the command line does not say travels
      // missing, and the skill asks the user for it in free text.
      const choices = parseChoices(input);
      await deliverSkill(
        ctx,
        skillInvocation(GENERATE_SKILL, {
          type: choices.type,
          reviewMode: choices.reviewMode,
          cli: await cliForSkill(),
          request: choices.request,
        })
      );
    },
  });

  pi.registerCommand("codetour-read", {
    description: "Read a CodeTour in this terminal: /codetour-read [tour]",
    handler: async (rawArgs, ctx) => {
      await readCommand(ctx, rawArgs);
    },
  });

  pi.registerCommand("codetour-write", {
    description: "Create or revise a CodeTour: /codetour-write [request]",
    handler: async (rawArgs, ctx) => {
      await deliverSkill(
        ctx,
        skillInvocation(WRITE_SKILL, {
          cli: await cliForSkill(),
          request: rawArgs.trim(),
        })
      );
    },
  });

  /** `/codetour-read` and `/codetour read`: a Tour title, or none to pick one. */
  async function readCommand(ctx: ExtensionContext, raw: string): Promise<void> {
    try {
      await readTour(pi, ctx, tourTitle(raw));
    } catch (error) {
      ctx.ui.notify(`CodeTour: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }

  /** The argv words the skill must call, recorded only when the CLI is known. */
  async function cliForSkill(): Promise<string[] | undefined> {
    const launcher = await installedLauncher();
    return launcher ? cliWords(launcher) : undefined;
  }

  /**
   * Deliver one skill invocation to the agent. The workspace is resolved first
   * (`ctx.cwd`, real path), so an unusable one names itself here instead of
   * failing later inside the skill. Nothing is written on this side: the agent
   * and the CLI own the Tour, so no run state has to be created or released.
   */
  async function deliverSkill(ctx: ExtensionContext, invocation: string): Promise<void> {
    const workspace = await realWorkspace(ctx.cwd);
    if (!workspace) {
      ctx.ui.notify(`CodeTour: ${ctx.cwd} is not a usable workspace.`, "error");
      return;
    }
    try {
      pi.sendUserMessage(invocation, { expandPromptTemplates: true });
    } catch (error) {
      ctx.ui.notify(
        `CodeTour: could not reach the agent (${
          error instanceof Error ? error.message : String(error)
        }).`,
        "error"
      );
    }
  }
}
