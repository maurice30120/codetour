/**
 * The ACP agent a Host drives: CodeTour as an external agent.
 *
 * The agent-side shape is the one the repository's ACP test double already
 * proved — typed request handlers on `acp.agent({ name })`, connected to a
 * stream — promoted to product code. It announces what the reader can choose
 * and nothing that would make it look like a model provider: the façade
 * orchestrates the reading surfaces, so no agent, no model and no mode list is
 * ever offered (ADR 0042).
 */
import { randomUUID } from "crypto";
import * as path from "path";
import * as acp from "@agentclientprotocol/sdk";
import { messageOf } from "codetour-agent-management";
import { discoverWorkspaceTours, repositoryRoot } from "../workspaceTours";
import { emitBlock, emptyWorkspaceBlock } from "./block";
import {
  STEP_CONFIG_ID,
  TOUR_CONFIG_ID,
  sessionConfigOptions,
  tourSession,
  type TourSession
} from "./session";

// Replaced by the CLI bundle with the package version (webpack.config.js); a
// compiled test or an embedder runs without it.
declare const CODETOUR_VERSION: string;

/** The version this agent reports to the Host, as the CLI reports its own. */
function cliVersion(): string {
  return typeof CODETOUR_VERSION === "string" ? CODETOUR_VERSION : "development";
}

/**
 * The workspace a Host opened.
 *
 * It is the `cwd` the Host named on `session/new` — never this process's own
 * directory, which belongs to the editor and to the caller, not to the reader.
 * A Host may open a directory inside a repository, so the workspace is the Git
 * worktree that directory belongs to; a directory that is no worktree at all is
 * a workspace with no Tour rather than a failure, and discovery says so.
 */
function workspaceRootOf(cwd: string): string {
  try {
    return repositoryRoot(cwd);
  } catch {
    return path.resolve(cwd);
  }
}

/**
 * The agent, with one session per `session/new`.
 *
 * A session is created once and then keeps its Tour and Step across the whole
 * conversation: the Host changes them through `session/set_config_option`, not
 * by opening another session.
 */
export function createCodeTourAcpAgent(): acp.AgentApp {
  const sessions = new Map<acp.SessionId, TourSession>();

  return acp
    .agent({ name: "codetour" })
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      // A reader that opens files and answers questions asks its Host for
      // nothing yet: no terminal, no file writing, no permission prompt.
      agentCapabilities: {},
      agentInfo: { name: "codetour", title: "CodeTour", version: cliVersion() }
    }))
    .onRequest(acp.methods.agent.session.new, async context => {
      const cwd = context.params.cwd;
      if (!path.isAbsolute(cwd)) {
        throw acp.RequestError.invalidParams(
          undefined,
          "The session working directory must be an absolute path."
        );
      }
      const workspace = workspaceRootOf(cwd);
      const session = tourSession(randomUUID(), workspace, await discoverWorkspaceTours(workspace));
      sessions.set(session.id, session);
      const configOptions = sessionConfigOptions(session);
      if (!configOptions) {
        // Nothing to select is nothing to announce: a select without a
        // `currentValue` is not an option a Host can honour. The session says
        // where Tours live and how to generate one instead of leaving the panel
        // empty. The block is scheduled rather than sent first, so the Host
        // holds the session before content names it — an update pointing at an
        // unknown session is exactly what a Host drops.
        setImmediate(() => {
          void emitBlock(context.client, session.id, emptyWorkspaceBlock()).catch(error => {
            console.error("CodeTour: " + messageOf(error));
          });
        });
        return { sessionId: session.id };
      }
      return { sessionId: session.id, configOptions };
    })
    .onRequest(acp.methods.agent.session.setConfigOption, context => {
      const session = sessions.get(context.params.sessionId);
      if (!session) {
        throw acp.RequestError.invalidParams(
          undefined,
          "The session is no longer open: start a new one."
        );
      }
      return {
        configOptions: applySelection(session, context.params.configId, context.params.value)
      };
    });
}

/**
 * Applies one selected value and answers with the complete option set the Host
 * must now show — the protocol's one atomic way of refreshing a dependent list.
 */
function applySelection(
  session: TourSession,
  configId: acp.SessionConfigId,
  value: acp.SessionConfigValueId | boolean
): acp.SessionConfigOption[] {
  if (typeof value !== "string") {
    throw acp.RequestError.invalidParams(
      undefined,
      "This option is a select: it takes the name of one of its choices."
    );
  }
  if (configId === TOUR_CONFIG_ID) {
    const tour = session.tours.find(candidate => candidate.id === value);
    if (!tour) {
      throw acp.RequestError.invalidParams(undefined, "That Tour is not in this workspace.");
    }
    // Another Tour is another tour of the code: it opens on its first Step,
    // never on a position carried over from the previous one.
    session.selection = { tour, stepIndex: 0 };
  } else if (configId === STEP_CONFIG_ID) {
    const selection = session.selection;
    const stepIndex = Number(value);
    if (
      !selection ||
      !Number.isInteger(stepIndex) ||
      stepIndex < 0 ||
      stepIndex >= selection.tour.steps.length
    ) {
      throw acp.RequestError.invalidParams(undefined, "That Step is not in this Tour.");
    }
    session.selection = { tour: selection.tour, stepIndex };
  } else {
    throw acp.RequestError.invalidParams(
      undefined,
      "Unknown configuration option: " + configId + "."
    );
  }
  const configOptions = sessionConfigOptions(session);
  if (!configOptions) {
    throw acp.RequestError.invalidParams(undefined, "This session has no Tour to select.");
  }
  return configOptions;
}
