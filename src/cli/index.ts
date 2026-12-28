#!/usr/bin/env node
import { promises as fs } from "fs";
import * as path from "path";
import { pathToFileURL } from "url";
import { Command, CommanderError } from "commander";
import { messageOf } from "codetour-agent-management";
import type { CodeTour } from "../store";
import { loadTour } from "../store/tourSchema";
import { runCreateTourCommand } from "./createTour";
import { runReviseTourCommand } from "./reviseTour";
import { runAcpServe } from "./acp/serve";
import { runMcpAppServeCommand } from "./mcpApp/serve";
import { doctor, installAgents, listAgents, uninstallAgents, agentIds } from "./agentIntegrations";
import { installChosenAgents, terminalSelectionSession } from "./agentSelection";
import {
  printHostPlans, printHostRemoval, runHostList, runHostRemove, runHostSetup
} from "./hostConfiguration";
import { installerManagedDirectory, removeInstallerInstallation } from "./installation";
import { runTerminalTour } from "./terminal";
import { runInternalOpenStepDiff } from "./internalOpenStepDiff";
import { runInternalOpenVsCode } from "./internalOpenVscode";
import { runInternalValidateTour } from "./internalValidateTour";
import { openTourInVsCode } from "./openInVscode";
import { defaultTerminalSession, handOffTtyToTourReader, HANDOFF_FLAG } from "./ttyHandoff";
import { resolveTourSelection } from "./tourResolution";
import { discoverWorkspaceTours, repositoryRoot } from "./workspaceTours";

const USAGE = "Usage: codetour [tour] [--renderer terminal|vscode]";

// Replaced by the CLI bundle with the package version (webpack.config.js).
declare const CODETOUR_VERSION: string;

// Only the CLI itself may describe the running script as the installed launcher.
// An embedder (a compiled test, another tool importing this module) used to be
// taken for the CLI because it also has a script in `process.argv[1]`, and the
// install then probed that script with `--version`: a test file re-ran itself
// instead of answering. The entry publishes its own path once, and the
// integration code falls back to the portable `codetour` command without it.
process.env.CODETOUR_CLI_ENTRY = path.resolve(process.argv[1] || "");

// The experimental TTY handoff flag (spike, ticket #243): variadic so the
// optional workspace root can follow the Tour file. The flag itself is
// spelled once, in the shared constant (review S2); this option spec only
// adds the value shape.
const HANDOFF_OPTION = HANDOFF_FLAG + " [paths...]";

interface Options {
  renderer?: string;
  install?: string | boolean;
  uninstall?: string | boolean;
  agents: boolean;
  doctor: boolean;
  internalListTours: boolean;
  internalResolveTour?: string | boolean;
  internalTourId?: string;
  internalTour?: string[];
  internalValidateTour?: string[];
  internalOpenVscode?: string[];
  internalOpenStepDiff?: string[];
  experimentalTtyHandoff?: string[]; }

function buildProgram(): Command {
  const command = new Command()
    .name("codetour")
    .enablePositionalOptions()
    .allowExcessArguments(false)
    .description("Read guided Tours of a codebase, and generate them with AI agents.")
    .version(typeof CODETOUR_VERSION === "string" ? CODETOUR_VERSION : "development", "--version", "print the CodeTour version")
    .argument("[title]", "Tour title or Tour file name")
    .option("--renderer <type>", "open the Tour as terminal (default) or vscode")
    .option(
      "--install [agent]",
      "install an agent integration: " + agentIds() +
        "; with no value, choose the Hosts in a picker; with 'all', every compatible agent"
    )
    .option(
      "--uninstall [agent]",
      "remove an agent integration installed by this CLI; with no value or 'all', every installed agent " +
        "and the CLI installed by the CodeTour Installer"
    )
    .option("--agents", "list every agent integration and its state")
    .option("--doctor", "diagnose this CLI and every agent integration")
    .option("--internal-list-tours", "print the discoverable Tours as JSON")
    .option("--internal-resolve-tour [title]", "resolve a Tour by title or file name and print its identity as JSON")
    .option("--internal-tour-id <id>", "open the Tour with this discovered identity")
    .option("--internal-tour <args...>", "internal: run the terminal reader on a Tour file")
    .option("--internal-validate-tour <args...>", "internal: validate a Tour against its workspace")
    .option("--internal-open-vscode <args...>", "internal: open a Tour file in VS Code at the active step")
    .option(
      "--internal-open-step-diff <args...>",
      "internal: open the native diff of a Tour Step's comparison (Tour file, Step number, optional " +
        "workspace; the Tour file's Git worktree root when it is omitted)"
    )
    .option(
      HANDOFF_OPTION,
      "experimental: hand this terminal's control to the Tour reader, " +
        "then return it to the agent session (prototype, ticket #243)"
    )
    .action(async (title: string | undefined, options: Options) => runWithOptions(options, title))
    .exitOverride()
    // The mapped messages in toCliError are the CLI's error contract; the
    // framework's own line would duplicate them.
    .configureOutput({ outputError: () => {} });
  // Tour creation: an agent hands over its JSON proposal and gets one JSON
  // result. These commands parse their own arguments and own their exit codes,
  // so the reader's error contract is untouched. They are reserved tokens: a
  // Tour with that exact title reaches the reader through the numbered prompt
  // or --internal-tour-id.
  for (const kind of ["project", "changes"] as const) {
    command
      .command("create-" + kind + "-tour [args...]")
      .description(
        "create a CodeTour " +
          (kind === "project" ? "Project" : "Changes") +
          " Tour from a JSON proposal"
      )
      .allowUnknownOption()
      .passThroughOptions()
      .helpOption(false)
      .action(async (args: string[]) => {
        process.exitCode = await runCreateTourCommand(kind, args);
      });
  }
  // Tour Revision: the same convention as the creation commands — its own
  // argument parsing and exit codes, one JSON result on stdout, and a reserved
  // token no Tour title can shadow.
  command
    .command("revise-tour [args...]")
    .description("revise an existing CodeTour from a partial Tour proposal")
    .allowUnknownOption()
    .passThroughOptions()
    .helpOption(false)
    .action(async (args: string[]) => {
      process.exitCode = await runReviseTourCommand(args);
    });
  // The ACP agent a Host drives. Like the creation commands it parses its own
  // (empty) command line and owns its exit code, and `acp` is a reserved token:
  // a Tour whose title is `acp` reaches the reader through the numbered prompt
  // or --internal-tour-id, never by name.
  command
    .command("acp")
    .description("speak the Agent Client Protocol, for a Host that runs CodeTour as an external agent")
    .command("serve")
    .description("serve an agent session on stdin and stdout")
    .action(async () => {
      process.exitCode = await runAcpServe();
    });
  // The MCP Apps reader a Host displays. Like the ACP command it parses its
  // own command line and owns its exit code, and `mcp-app` is a reserved
  // token: a Tour whose title is `mcp-app` reaches the reader through the
  // numbered prompt or --internal-tour-id, never by name. The retired `mcp`
  // generation entry stays retired (ADR 0038): this server reads only, binds
  // no public interface, and nothing starts it but an explicit Host command.
  command
    .command("mcp-app")
    .description("serve the CodeTour MCP App reader, for a Host that displays it")
    .command("serve")
    .description("serve the reader MCP App on one explicit local transport")
    .option("--stdio", "speak the Model Context Protocol on stdin and stdout")
    .option("--http", "serve Streamable HTTP on the loopback interface only")
    .option("--port <number>", "TCP port for --http (default: the PORT environment variable or 3001)")
    .allowExcessArguments(false)
    .action(async (options: { stdio?: boolean; http?: boolean; port?: string }) => {
      process.exitCode = await runMcpAppServeCommand(options);
    });
  // Host registration proposals (ticket #472): the registrations a Host reads
  // — the MCP Apps reader for VS Code, the ACP agent for Zed — proposed from
  // the CLI with the exact changes displayed before approval, and removable.
  // `host` joins `acp` and `mcp-app` as a reserved token: a Tour whose title
  // is `host` reaches the reader through the numbered prompt or
  // --internal-tour-id, never by name. Nothing is registered automatically:
  // only an explicit `host setup` writes, and only after an approval.
  const hostCommand = command
    .command("host")
    .description("propose, list and remove the CodeTour registrations a Host reads");
  hostCommand
    .command("list")
    .description("report every host registration proposal and its state")
    .action(async () => {
      const { plans, errors } = await runHostList();
      printHostPlans(line => console.log(line), "Host registrations:", plans);
      for (const error of errors) console.error("CodeTour: " + error);
      process.exitCode = errors.length ? 1 : 0;
    });
  hostCommand
    .command("setup <host>")
    .description("display the exact registration changes for a Host (vscode, zed or all) and apply them on approval")
    .action(async (hostId: string) => {
      const report = await runHostSetup(hostId, terminalSelectionSession());
      for (const error of report.errors) console.error("CodeTour: " + error);
      process.exitCode = report.exitCode;
    });
  hostCommand
    .command("remove <host>")
    .description("remove only the registration entries this CLI manages (vscode, zed or all)")
    .action(async (hostId: string) => {
      const report = await runHostRemove(hostId);
      printHostRemoval(line => console.log(line), hostId, report);
      for (const error of report.errors) console.error("CodeTour: " + error);
      process.exitCode = report.exitCode;
    });
  return command;
}

// Commander errors keep the established CLI message contract: the tests and
// the Copilot adapter rely on these exact wordings.
function toCliError(error: CommanderError): Error {
  if (error.code === "commander.helpDisplayed") return error as unknown as Error;
  const message = error.message.replace(/^error: /, "");
  const unknownOption = message.match(/unknown option '([^']+)'/);
  if (unknownOption) return new Error(`Unknown option: ${unknownOption[1]}. ${USAGE}`);
  const missingValue = message.match(/option '([^']+)'.*argument missing/);
  if (missingValue) {
    const option = missingValue[1].split(" ")[0];
    return new Error(
      option === "--renderer"
        ? "Missing value for --renderer (terminal or vscode)."
        : `Missing value for ${option}.`
    );
  }
  if (message.includes("too many arguments")) {
    return new Error(`Only one Tour name is allowed. ${USAGE}`);
  }
  return new Error(message);
}

async function pickTour(tours: CodeTour[], requested?: string): Promise<CodeTour> {
  // Resolution rules (exact title, file-name fallback, unique-Tour
  // shortcut) live in the shared contract; the interactive prompt below
  // only handles the case it can serve: no requested title, many Tours.
  if (!requested && tours.length > 1) {
    console.log("Select an existing CodeTour:");
    tours.forEach((tour, index) => console.log("  " + (index + 1) + ". " + tour.title));
    const answer = await new Promise<string>((resolve, reject) => {
      const readline = require("readline").createInterface({ input: process.stdin });
      let answered = false;
      process.stdout.write("Tour number: ");
      readline.once("line", (value: string) => {
        answered = true;
        resolve(value);
        readline.close();
      });
      readline.once("close", () => {
        if (!answered) reject(new Error("Tour selection cancelled."));
      });
    });
    const selection = Number(answer);
    if (!Number.isInteger(selection) || selection < 1 || selection > tours.length) {
      throw new Error("Invalid Tour selection: " + answer);
    }
    return tours[selection - 1];
  }
  return resolveTourSelection(tours, requested);
}

// `--install` without a value is the interactive picker (decision §8 of spec
// #320): the terminal chooses among the Hosts (Copilot, Pi, VS Code). `all` keeps the
// non-interactive batch, and any other value names one agent.
// `--uninstall` has no picker: without a value it removes every integration
// this CLI installed, which stays scriptable.
function agentId(value: string | boolean): string | undefined {
  if (typeof value !== "string") return undefined;
  return value === "all" ? undefined : value;
}

async function runWithOptions(options: Options, title: string | undefined): Promise<void> {
  // The experimental TTY handoff (spike, ticket #243) runs before everything
  // else and never reaches the standard reading path: the session's terminal
  // is lent to the full terminal reader, then returned to the session.
  if (options.experimentalTtyHandoff) {
    // Commander maps a variadic option without a value to `true`: treating
    // the bare flag as the argument list crashed with
    // `TypeError: boolean true is not iterable` before the Tour was ever
    // read (review F1). The flag is never propagated to the spawned reader
    // (`ttyHandoff.ts`), so this guard only receives that bare form.
    if (!Array.isArray(options.experimentalTtyHandoff)) {
      throw new Error("The experimental TTY handoff requires a Tour file path.");
    }
    const [handoffTour, handoffRoot] = options.experimentalTtyHandoff;
    if (!handoffTour) {
      throw new Error("The experimental TTY handoff requires a Tour file path.");
    }
    console.log("CodeTour (experimental): handing this terminal's control to the Tour reader;");
    console.log("CodeTour (experimental): leave the Tour to return control to your session.");
    const handoff = await handOffTtyToTourReader(
      { tourPath: handoffTour, workspaceRoot: handoffRoot },
      { session: defaultTerminalSession() }
    );
    if (handoff.reason) console.error("CodeTour (experimental): " + handoff.reason);
    if (handoff.handedOff) {
      console.log("CodeTour (experimental): terminal returned to the session.");
    }
    if (handoff.interrupted || (handoff.spawned && handoff.exitCode !== 0)) {
      process.exitCode = handoff.exitCode ?? 1;
    }
    return;
  }

  // Agent integrations run before Tour discovery: an installation is a
  // machine-level action, valid outside any Git worktree.
  if (options.agents) {
    await listAgents();
    return;
  }
  if (options.doctor) {
    await doctor();
    return;
  }
  if (options.install !== undefined) {
    const report = typeof options.install === "string"
      ? await installAgents(agentId(options.install))
      : await installChosenAgents(terminalSelectionSession());
    if (report.failed) process.exitCode = 1;
    return;
  }
  if (options.uninstall) {
    const id = agentId(options.uninstall);
    const report = await uninstallAgents(id);
    if (report.failed) process.exitCode = 1;
    // Removing everything also removes the Installer's own copy of this CLI,
    // never a development build or an npm-installed CLI. After a failure the
    // CLI stays, so the removal can be retried.
    const managed = id === undefined ? installerManagedDirectory(process.env.CODETOUR_CLI_ENTRY) : undefined;
    if (managed && report.failed) {
      console.error(`CodeTour: the CLI at ${managed} was kept so that 'codetour --uninstall' can be retried.`);
    } else if (managed) {
      await removeInstallerInstallation(managed);
    }
    return;
  }

  if (options.internalValidateTour) {
    if (options.internalValidateTour.length > 2) {
      console.error("CodeTour: validation requires a Tour path and optional workspace root.");
      process.exitCode = 2;
      return;
    }
    const [tour, root] = options.internalValidateTour;
    let workspace: string;
    try {
      workspace = root || repositoryRoot(path.dirname(path.resolve(tour)));
    } catch (error) {
      console.error(`CodeTour: ${(error as Error).message}`);
      process.exitCode = 2;
      return;
    }
    process.exitCode = await runInternalValidateTour(tour, workspace);
    return;
  }

  if (options.internalTour) {
    if (options.internalTour.length < 1 || options.internalTour.length > 2) {
      throw new Error("Internal terminal runner requires a Tour path and optional workspace root.");
    }
    const source = loadTour(
      await fs.readFile(options.internalTour[0], "utf8"),
      pathToFileURL(options.internalTour[0]).toString()
    );
    await runTerminalTour(source, repositoryRoot(options.internalTour[1] || path.dirname(options.internalTour[0])));
    return;
  }

  if (options.internalOpenVscode) {
    await runInternalOpenVsCode(options.internalOpenVscode);
    return;
  }

  if (options.internalOpenStepDiff) {
    await runInternalOpenStepDiff(options.internalOpenStepDiff);
    return;
  }

  // The renderer is validated before Git worktree detection, exactly as the
  // previous hand-rolled parser did: a bad renderer fails anywhere.
  const renderer = options.renderer ?? "terminal";
  if (renderer !== "terminal" && renderer !== "vscode") {
    throw new Error("Unknown renderer '" + renderer +
      "'. Use terminal or vscode.");
  }

  const root = repositoryRoot(process.cwd());
  const tours = await discoverWorkspaceTours(root);
  if (options.internalListTours) {
    console.log(JSON.stringify(tours.map(tour => ({id: tour.id, title: tour.title}))));
    return;
  }
  // Non-interactive resolution surface for the Copilot adapter: resolve the
  // shared selection contract for an optional requested title and print the
  // resolved identity, or fail with the exact resolution error. No prompt.
  if (options.internalResolveTour !== undefined) {
    if (title) throw new Error("Only one Tour name is allowed. " + USAGE);
    const requested = typeof options.internalResolveTour === "string" ? options.internalResolveTour : undefined;
    const resolved = resolveTourSelection(tours, requested);
    console.log(JSON.stringify({id: resolved.id, title: resolved.title}));
    return;
  }
  // An explicitly selected identity is resolved in this workspace's discovered
  // list: an unknown or stale id fails instead of falling back to a prompt.
  let selected: CodeTour | undefined;
  if (options.internalTourId) {
    selected = tours.find(tour => tour.id === options.internalTourId);
    if (!selected) throw new Error("Selected Tour is no longer available.");
    if (title) throw new Error("Only one Tour can be selected.");
  }
  const tour = selected ?? await pickTour(tours, title);

  // Browser playback is hosted only by standard MCP Apps clients (#457).
  // Legacy HTML export and bespoke HTTP reader are deliberately removed.
  if (renderer === "vscode") {
    await openTourInVsCode({ tourId: tour.id, workspaceRoot: root, step: 0 });
  } else {
    await runTerminalTour(tour, root);
  }
}

async function main(): Promise<void> {
  const command = buildProgram();
  try {
    await command.parseAsync(process.argv, { from: "node" });
  } catch (error) {
    if ((error as CommanderError).code === "commander.helpDisplayed") return;
    if ((error as CommanderError).code === "commander.version") return;
    // A command with subcommands but no action prints its help and raises
    // `commander.help`: that is an informational success, not a JSON result.
    if ((error as CommanderError).code === "commander.help") return;
    if ((error as CommanderError).code === "commander.optionMissingArgument" &&
        (error as Error).message.includes("--internal-validate-tour")) {
      console.error("CodeTour: validation requires a Tour path and optional workspace root.");
      process.exitCode = 2;
      return;
    }
    throw toCliError(error as CommanderError);
  }
}

void main().catch(error => {
  console.error("CodeTour: " + messageOf(error));
  process.exitCode = 1;
});
