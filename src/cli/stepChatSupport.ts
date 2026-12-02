import { execFileSync } from "node:child_process";
import {
  AGENT_CATALOGUE,
  agentCatalogueLabel,
  createAgentController,
  type AgentController,
  type AgentProfile,
  type StepChatContext
} from "codetour-agent-management";
import { sourceLineCount, stepContextWindow } from "../core/stepContextWindow";
import type { CodeTour, CodeTourStep } from "../store";
import type { ReadonlyStepContext } from "./stepContext";

/**
 * The terminal's explanation when no ACP agent is installed on the machine:
 * the catalogue, in its rank order, is the only list this sentence spells.
 */
export const NO_AGENT_INSTALLED_MESSAGE =
  `No ACP agent is installed (${agentCatalogueLabel("sentence")}).`;

/**
 * The terminal reader's Agent Controller: the one it shares with the VS Code
 * panel and the local web reader (ADR 0044). It owns the probe, the selection
 * and its fallback, the model memory and the ACP sessions of one reading; the
 * terminal composes it here with the catalogue's profiles instead of keeping
 * a composition of its own.
 */
export function createTerminalAgentController(
  root: string,
  options: { profiles?: readonly AgentProfile[]; env?: NodeJS.ProcessEnv } = {}
): AgentController {
  return createAgentController({
    workspaceRoot: root,
    profiles: options.profiles ?? terminalAgentProfiles(options.env ?? process.env)
  });
}

/**
 * The Agent Profiles the terminal reader operates on: the versioned catalogue,
 * restricted by name under `CODETOUR_ACP_PROVIDER`, or replaced by the single
 * explicit profile `CODETOUR_ACP_COMMAND` (with `CODETOUR_ACP_ARGS`) declares.
 * The explicit options stay in front of the catalogue, exactly as before
 * (ADR 0033): a reader who names an agent keeps it, whatever is installed.
 */
export function terminalAgentProfiles(
  env: NodeJS.ProcessEnv = process.env
): readonly AgentProfile[] {
  const command = env.CODETOUR_ACP_COMMAND?.trim();
  if (command) {
    return [{
      name: "custom",
      rank: 0,
      entry: cwd => ({
        command,
        args: (env.CODETOUR_ACP_ARGS ?? "").split(" ").filter(Boolean),
        cwd
      })
    }];
  }
  const only = env.CODETOUR_ACP_PROVIDER?.trim().toLowerCase();
  if (!only) return AGENT_CATALOGUE;
  return AGENT_CATALOGUE.filter(profile => profile.name.toLowerCase().includes(only));
}

/**
 * The Step context a question is grounded in: the code the reader sees, or
 * both snapshots of a diff Step. A target that cannot be read is reported as
 * unavailable rather than replaced by another file.
 */
export function buildStepChatContext(
  tour: CodeTour,
  step: CodeTourStep,
  context: ReadonlyStepContext,
  readCommitFile: (ref: string, file: string) => string | undefined = () => undefined
): StepChatContext {
  const description = step.description ?? "";
  const file = step.file || step.uri;
  if (context.kind === "code") {
    // The window comes from the shared policy, built on the whole displayed
    // source rather than on the reader's narrowed text, so the terminal and
    // VS Code send byte-identical code for the same step (ADR 0043).
    const source = context.source ?? context.text ?? "";
    const window = stepContextWindow({
      path: file,
      source,
      lineCount: sourceLineCount(source),
      anchors: step
    });
    return {
      available: true,
      path: file,
      code: window.text,
      description,
      ...(window.diagnostic ? { diagnostic: window.diagnostic } : {})
    };
  }
  if (context.kind === "diff" && step.file && tour.baseRef && tour.ref) {
    const basePath = step.baseFile || step.file;
    const original = readCommitFile(tour.baseRef, basePath);
    const modified = readCommitFile(tour.ref, step.file);
    if (original !== undefined && modified !== undefined) {
      return {
        available: true,
        path: step.file,
        diff: {
          original: { path: basePath, ref: tour.baseRef, code: original },
          modified: { path: step.file, ref: tour.ref, code: modified }
        },
        description
      };
    }
  }
  // The shared classification decided this target cannot be displayed —
  // binary, too large, absent, or an action only VS Code runs. The declared
  // target, if any, is what the agent is told; no code is ever substituted,
  // and a diagnostic travels exactly as the reader displays it.
  const target = step.file || step.uri || step.directory;
  return {
    available: false,
    ...(target ? { path: target } : {}),
    ...(context.diagnostic ? { diagnostic: context.diagnostic } : {}),
    description
  };
}

/** Reads one file as it exists at a commit, or undefined when it cannot. */
export function commitFileReader(root: string): (ref: string, file: string) => string | undefined {
  return (ref, file) => {
    if (!/^[a-f0-9]{40}$/.test(ref)) return undefined;
    try {
      return execFileSync("git", ["show", ref + ":" + file.replace(/\\/g, "/")], {
        cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 20 * 1024 * 1024
      });
    } catch {
      return undefined;
    }
  };
}
