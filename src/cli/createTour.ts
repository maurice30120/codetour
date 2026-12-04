import { createChangesTour, createProjectTour } from "codetour-tour-generation";
import type { CreationFailure, CreationResult, TourKind } from "codetour-tour-generation";
import { messageOf } from "codetour-agent-management";
import {
  CONSOLE_IO,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_USAGE,
  ProposalSyntaxError,
  ProposalUsageError,
  type ProposalCommandIO,
  failureDocument,
  parseProposalArguments,
  readProposal,
  reportFailure,
  requireValue,
  resolveWorkspace,
} from "./proposalCommand";

// Tour creation from the command line: an agent hands over its JSON proposal
// and gets one JSON result. The business rules live in the shared
// `codetour-tour-generation` package, so this surface applies the same
// validation, the same confinement and the same atomic write as every caller.
//
// Output contract (DESIGN §2): stdout carries exactly one JSON document,
// stderr carries diagnostics only, and the exit code says how to react.
//   0  the Tour was created
//   1  the proposal, the validation or the creation failed; a failure
//      document is printed, never a success one
//   2  usage or IO failure: missing or unknown argument, unusable workspace,
//      unreadable proposal file, explicit help request

function commandName(kind: TourKind): string {
  return `create-${kind}-tour`;
}

function usage(kind: TourKind): string {
  const tourName = kind === "project" ? "Project Tour" : "Changes Tour";
  return [
    `Usage: codetour ${commandName(kind)} --workspace <dir> [--proposal <file|->]`,
    "",
    `Create a CodeTour ${tourName} from a JSON proposal.`,
    "",
    "Options:",
    "  --workspace <dir>    workspace root the Tour is created in (required)",
    "  --proposal <file|->  JSON proposal file, or - for standard input (default)",
    "  -h, --help           show this help",
    "",
    "The result is one JSON document on stdout; diagnostics go to stderr.",
    "Exit codes: 0 created, 1 proposal or creation refused, 2 usage or IO failure.",
  ].join("\n");
}

const OPTIONS = { valueOptions: ["--workspace", "--proposal"] } as const;

function parseArguments(argv: string[]) {
  const parsed = parseProposalArguments(argv, OPTIONS);
  if (!parsed.help) {
    requireValue(parsed, "--workspace", "Missing required option: --workspace <dir>.");
  }
  return parsed;
}

function create(kind: TourKind, workspaceRoot: string, proposal: unknown): Promise<CreationResult> {
  const options = { workspaceRoot, proposal, surface: commandName(kind) };
  return kind === "project" ? createProjectTour(options) : createChangesTour(options);
}

// Run one creation command. Returns the process exit code; nothing is written
// to stdout except the single result document.
export async function runCreateTourCommand(
  kind: TourKind,
  argv: string[],
  io: ProposalCommandIO = CONSOLE_IO
): Promise<number> {
  try {
    const parsed = parseArguments(argv);
    if (parsed.help) {
      // Exit 0 means a Tour was created, so usage text never travels on
      // stdout: an explicit help request is a usage answer, and stdout stays
      // empty.
      io.err(usage(kind));
      return EXIT_USAGE;
    }
    const workspaceRoot = resolveWorkspace(parsed.values.get("--workspace") as string);
    const proposal = await readProposal(parsed.values.get("--proposal"));
    const result = await create(kind, workspaceRoot, proposal);
    if (!result.ok) {
      io.out(JSON.stringify(failureDocument(result)));
      reportFailure(io, "creation", result);
      return EXIT_REFUSED;
    }
    io.out(
      JSON.stringify({
        ok: true,
        kind: result.kind,
        tourPath: result.tourPath,
        title: result.title,
        stepCount: result.stepCount,
        warnings: result.warnings,
      })
    );
    return EXIT_OK;
  } catch (error) {
    if (error instanceof ProposalUsageError) {
      io.err(`CodeTour: ${error.message}`);
      io.err(usage(kind));
      return EXIT_USAGE;
    }
    if (error instanceof ProposalSyntaxError) {
      const failure: CreationFailure = {
        ok: false,
        code: "INVALID_PROPOSAL",
        message: error.message,
      };
      io.out(JSON.stringify(failureDocument(failure)));
      reportFailure(io, "creation", failure);
      return EXIT_REFUSED;
    }
    // An unclassified failure still owes the caller one JSON document on
    // stdout: exit 1 promises a failure document, and an empty stdout would
    // read as a crash the skill cannot act on.
    const failure: CreationFailure = {
      ok: false,
      code: "INTERNAL_ERROR",
      message: messageOf(error),
    };
    io.out(JSON.stringify(failureDocument(failure)));
    io.err(`CodeTour: internal error: ${failure.message}`);
    if (error instanceof Error && error.stack !== undefined) {
      io.err(error.stack);
    }
    return EXIT_REFUSED;
  }
}
