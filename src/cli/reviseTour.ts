import { reviseTour } from "codetour-tour-generation";
import type { CreationFailure } from "codetour-tour-generation";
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

// Tour Revision from the command line: an agent hands over a partial Tour
// proposal, previews it, then writes it once the user approved that exact
// preview. The business rules live in the shared `codetour-tour-generation`
// package, so this surface applies the same validation, the same confinement
// and the same atomic write as every caller.
//
// Output contract (DESIGN §2): stdout carries exactly one JSON document,
// stderr carries diagnostics only, and the exit code says how to react.
//   0  the Tour was revised (or, with --dry-run, would be)
//   1  the proposal, the validation or the revision failed; a failure document
//      is printed, never a success one
//   2  usage or IO failure: missing or unknown argument, unusable workspace,
//      unreadable proposal file, explicit help request

const USAGE = [
  "Usage: codetour revise-tour --workspace <dir> --tour <id-or-path> --proposal <file|-> [--dry-run] [--fingerprint <hex>]",
  "",
  "Revise an existing CodeTour from a partial Tour proposal.",
  "",
  "Options:",
  "  --workspace <dir>     workspace root the Tour lives in (required)",
  "  --tour <id-or-path>   Tour to revise: a file:// Tour id, or an absolute",
  "                        or workspace-relative .tour path (required)",
  "  --proposal <file|->   partial Tour proposal file, or - for standard input (default)",
  "  --dry-run             validate and report, write nothing",
  "  --fingerprint <hex>   SHA-256 the preview returned; required to write,",
  "                        and only valid without --dry-run",
  "  -h, --help            show this help",
  "",
  "The result is one JSON document on stdout; diagnostics go to stderr.",
  "Exit codes: 0 revised, 1 proposal or revision refused, 2 usage or IO failure.",
].join("\n");

const OPTIONS = {
  valueOptions: ["--workspace", "--tour", "--proposal", "--fingerprint"],
  flags: ["--dry-run"],
} as const;

const FINGERPRINT = /^[0-9a-f]{64}$/i;

function parseArguments(argv: string[]) {
  const parsed = parseProposalArguments(argv, OPTIONS);
  if (parsed.help) return parsed;
  requireValue(parsed, "--workspace", "Missing required option: --workspace <dir>.");
  requireValue(parsed, "--tour", "Missing required option: --tour <id-or-path>.");
  const dryRun = parsed.flags.has("--dry-run");
  const fingerprint = parsed.values.get("--fingerprint");
  if (dryRun && fingerprint !== undefined) {
    // A preview writes nothing, so a fingerprint has nothing to guard; accepting
    // one would silently drop what the caller believed it was passing.
    throw new ProposalUsageError("--fingerprint is only valid without --dry-run.");
  }
  if (!dryRun && fingerprint === undefined) {
    throw new ProposalUsageError(
      "Missing required option: --fingerprint <hex> (required unless --dry-run)."
    );
  }
  if (fingerprint !== undefined && !FINGERPRINT.test(fingerprint.trim())) {
    throw new ProposalUsageError(
      `--fingerprint must be the SHA-256 the preview returned: ${fingerprint}`
    );
  }
  return parsed;
}

// Run the revision command. Returns the process exit code; nothing is written
// to stdout except the single result document.
export async function runReviseTourCommand(
  argv: string[],
  io: ProposalCommandIO = CONSOLE_IO
): Promise<number> {
  try {
    const parsed = parseArguments(argv);
    if (parsed.help) {
      // Exit 0 means a Tour was revised, so usage text never travels on
      // stdout: an explicit help request is a usage answer, and stdout stays
      // empty.
      io.err(USAGE);
      return EXIT_USAGE;
    }
    const workspaceRoot = resolveWorkspace(parsed.values.get("--workspace") as string);
    const proposal = await readProposal(parsed.values.get("--proposal"));
    const result = await reviseTour({
      workspaceRoot,
      tour: parsed.values.get("--tour") as string,
      proposal,
      dryRun: parsed.flags.has("--dry-run"),
      fingerprint: parsed.values.get("--fingerprint")?.trim().toLowerCase(),
    });
    if (!result.ok) {
      io.out(JSON.stringify(failureDocument(result)));
      reportFailure(io, "revision", result);
      return EXIT_REFUSED;
    }
    io.out(
      JSON.stringify({
        ok: true,
        dryRun: result.dryRun,
        tourPath: result.tourPath,
        title: result.title,
        stepCount: result.stepCount,
        fingerprint: result.fingerprint,
        warnings: result.warnings,
      })
    );
    return EXIT_OK;
  } catch (error) {
    if (error instanceof ProposalUsageError) {
      io.err(`CodeTour: ${error.message}`);
      io.err(USAGE);
      return EXIT_USAGE;
    }
    if (error instanceof ProposalSyntaxError) {
      const failure: CreationFailure = {
        ok: false,
        code: "INVALID_PROPOSAL",
        message: error.message,
      };
      io.out(JSON.stringify(failureDocument(failure)));
      reportFailure(io, "revision", failure);
      return EXIT_REFUSED;
    }
    // Anything else is an IO failure on the command line's own inputs — an
    // unreadable or unparsable Tour file, a stored commit that no longer
    // resolves, a failed write. Exit 2 promises no result document: the Tour
    // was not revised, and stderr says why.
    io.err(`CodeTour: ${messageOf(error)}`);
    if (error instanceof Error && error.stack !== undefined) {
      io.err(error.stack);
    }
    return EXIT_USAGE;
  }
}
