import {
  agentCatalogueLabel,
  catalogueProfiles,
  commandExists,
  createFallbackStepChatResponder,
  type AcpAgentProfile,
  type StepChatContext,
  type StepChatResponder
} from "codetour-agent-management";
import { comparisonPaths } from "../core/stepContextDiff";
import { sourceLineCount, stepContextWindow } from "../core/stepContextWindow";
import type { CodeTourStep } from "../store";
import type { ReadonlyStepContext } from "./stepContext";

/**
 * The terminal's explanation when no ACP agent is installed on the machine:
 * the catalogue, in its rank order, is the only list this sentence spells.
 */
export const NO_AGENT_INSTALLED_MESSAGE =
  `No ACP agent is installed (${agentCatalogueLabel("sentence")}).`;

export interface TerminalChatSession {
  /**
   * The first installed Agent Profile: only the preselection the panel names
   * until a session handshake confirms the agent that really answers.
   */
  profile?: AcpAgentProfile;
  /**
   * The Tour Step Conversation responder: automatic failover until the reader
   * chooses an installed Agent Profile.
   */
  responder?: StepChatResponder;
  agentNames?: readonly string[];
  selectAgent?(name: string): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * The terminal reader's Tour Step Conversation session. Only installed
 * candidates are tried, in rank order until a manual Agent Profile choice.
 * The reader starts a session when it opens the model picker or asks a question.
 */
export function openTerminalChat(
  root: string,
  options: {
    profiles?: AcpAgentProfile[];
    exists?: (command: string) => boolean;
    createResponder?: (profiles: AcpAgentProfile[]) => StepChatResponder;
    env?: NodeJS.ProcessEnv;
  } = {}
): TerminalChatSession {
  const env = options.env ?? process.env;
  const exists = options.exists ?? commandExists;
  const profiles = (options.profiles ?? configuredProfiles(root, env))
    .filter(profile => exists(profile.entry.command));
  if (!profiles.length) {
    return { dispose: async () => undefined };
  }
  let chosen: AcpAgentProfile | undefined;
  const responder = options.createResponder?.(profiles) ??
    createFallbackStepChatResponder(() => chosen ? [chosen] : profiles);
  return {
    get profile() { return chosen ?? profiles[0]; },
    responder,
    agentNames: profiles.map(profile => profile.name),
    async selectAgent(name) {
      const profile = profiles.find(candidate => candidate.name === name);
      if (!profile || profile === chosen) return;
      chosen = profile;
      await responder.dispose?.();
    },
    async dispose() {
      await responder.dispose?.();
    }
  };
}

/**
 * `CODETOUR_ACP_COMMAND` (with `CODETOUR_ACP_ARGS`) runs one explicit ACP
 * command, as the tests and an advanced reader do; `CODETOUR_ACP_PROVIDER`
 * restricts the installed Agent Profiles by name. Otherwise every launchable
 * profile on PATH is a candidate, in the catalogue's rank order.
 */
function configuredProfiles(root: string, env: NodeJS.ProcessEnv): AcpAgentProfile[] {
  const command = env.CODETOUR_ACP_COMMAND?.trim();
  if (command) {
    return [{
      name: "custom",
      entry: {
        command,
        args: (env.CODETOUR_ACP_ARGS ?? "").split(" ").filter(Boolean),
        cwd: root
      }
    }];
  }
  const only = env.CODETOUR_ACP_PROVIDER?.trim().toLowerCase();
  const profiles = catalogueProfiles(root);
  if (!only) return profiles;
  return profiles.filter(profile => profile.name.toLowerCase().includes(only));
}

/**
 * The Step context a question is grounded in: the code the reader sees, or
 * the comparison a diff Step displays. The displayed bytes and the sent
 * bytes are one resolution — the diff the reader renders is the diff the
 * agent receives — and a target that cannot be resolved is reported as
 * unavailable rather than replaced by another file.
 */
export function buildStepChatContext(
  step: CodeTourStep,
  context: ReadonlyStepContext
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
  if (context.kind === "diff" && context.comparison) {
    // The complete unified diff the reader displays, with the commits and
    // paths it compares: one resolution feeds both the display and the
    // agent, so the two can never drift (ADR 0043).
    return {
      available: true,
      path: comparisonPaths(context.comparison),
      diff: { text: context.text ?? "", ...context.comparison },
      description
    };
  }
  if (context.comparison) {
    // A diff Step whose comparison could not be resolved: the agent learns
    // which commits and paths are missing, and no other file stands in.
    return {
      available: false,
      path: file,
      description,
      diagnostic: context.diagnostic,
      comparison: context.comparison
    };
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

