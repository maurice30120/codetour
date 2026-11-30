import { promises as fs } from "fs";
import { createContext, reviseTour } from "codetour-tour-generation";
import type { CreationFailure } from "codetour-tour-generation";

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

export interface RevisionCommandIO {
  out: (text: string) => void;
  err: (text: string) => void;
}

const consoleIO: RevisionCommandIO = {
  out: text => console.log(text),
  err: text => console.error(text),
};

const EXIT_REVISED = 0;
const EXIT_REFUSED = 1;
const EXIT_USAGE = 2;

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
  "  --fingerprint <hex>   SHA-256 the preview returned; required unless --dry-run",
  "  -h, --help            show this help",
  "",
  "The result is one JSON document on stdout; diagnostics go to stderr.",
  "Exit codes: 0 revised, 1 proposal or revision refused, 2 usage or IO failure.",
].join("\n");

// A usage or IO failure: the command line itself is unusable, so nothing was
// attempted and no result document exists.
class RevisionUsageError extends Error {}

// The proposal was read but is not JSON: the call was well formed, its content
// is not.
class ProposalSyntaxError extends Error {}

interface RevisionArguments {
  help: boolean;
  workspace?: string;
  tour?: string;
  proposal?: string;
  dryRun: boolean;
  fingerprint?: string;
}

const VALUE_OPTIONS = ["--workspace", "--tour", "--proposal", "--fingerprint"] as const;
type ValueOption = (typeof VALUE_OPTIONS)[number];

function assign(parsed: RevisionArguments, option: ValueOption, value: string): void {
  if (option === "--workspace") parsed.workspace = value;
  else if (option === "--tour") parsed.tour = value;
  else if (option === "--proposal") parsed.proposal = value;
  else parsed.fingerprint = value;
}

// The arguments are parsed here rather than by the option framework: the
// revision command owns its exit codes and its diagnostics, like the creation
// commands whose contract it shares.
function parseArguments(argv: string[]): RevisionArguments {
  const parsed: RevisionArguments = { help: false, dryRun: false };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      parsed.help = true;
    } else if (argument === "--dry-run") {
      parsed.dryRun = true;
    } else if ((VALUE_OPTIONS as readonly string[]).includes(argument)) {
      const value = argv[index + 1];
      // A lone "-" is a value (standard input), never an option.
      if (value === undefined || (value.startsWith("-") && value !== "-")) {
        throw new RevisionUsageError(`Missing value for ${argument}.`);
      }
      assign(parsed, argument as ValueOption, value);
      index++;
    } else if (VALUE_OPTIONS.some(option => argument.startsWith(`${option}=`))) {
      const separator = argument.indexOf("=");
      const value = argument.slice(separator + 1);
      if (value.trim() === "") {
        throw new RevisionUsageError(`Missing value for ${argument.slice(0, separator)}.`);
      }
      assign(parsed, argument.slice(0, separator) as ValueOption, value);
    } else if (argument.startsWith("-") && argument !== "-") {
      throw new RevisionUsageError(`Unknown option: ${argument}.`);
    } else {
      throw new RevisionUsageError(`Unexpected argument: ${argument}.`);
    }
  }
  if (parsed.help) return parsed;
  if (parsed.workspace === undefined) {
    throw new RevisionUsageError("Missing required option: --workspace <dir>.");
  }
  if (parsed.tour === undefined) {
    throw new RevisionUsageError("Missing required option: --tour <id-or-path>.");
  }
  if (!parsed.dryRun && parsed.fingerprint === undefined) {
    throw new RevisionUsageError(
      "Missing required option: --fingerprint <hex> (required unless --dry-run)."
    );
  }
  if (parsed.fingerprint !== undefined && !/^[0-9a-f]{64}$/i.test(parsed.fingerprint.trim())) {
    throw new RevisionUsageError(
      `--fingerprint must be the SHA-256 the preview returned: ${parsed.fingerprint}`
    );
  }
  return parsed;
}

// The workspace is an explicit argument on every revision: the revision rules
// canonicalize it, and an unusable directory is a usage failure rather than a
// rejected proposal.
function resolveWorkspace(value: string): string {
  try {
    return createContext(value).root;
  } catch {
    throw new RevisionUsageError(`--workspace is not an accessible directory: ${value}`);
  }
}

function readStandardInput(): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => {
      text += chunk;
    });
    process.stdin.on("end", () => resolve(text));
    process.stdin.on("error", reject);
  });
}

async function readProposalText(source: string | undefined): Promise<string> {
  if (source === undefined || source === "-") {
    // Reading a terminal would block until the user types an end of file; say
    // what is missing instead of appearing to hang.
    if (process.stdin.isTTY) {
      throw new RevisionUsageError(
        "No proposal on standard input; pass --proposal <file> or pipe the JSON proposal."
      );
    }
    return readStandardInput();
  }
  try {
    return await fs.readFile(source, "utf8");
  } catch (error) {
    throw new RevisionUsageError(
      `Unable to read the proposal file ${source}: ${(error as Error).message}`
    );
  }
}

async function readProposal(source: string | undefined): Promise<unknown> {
  const text = await readProposalText(source);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ProposalSyntaxError(`The proposal is not valid JSON: ${(error as Error).message}`);
  }
}

function failureDocument(failure: CreationFailure): Record<string, unknown> {
  return {
    ok: false,
    code: failure.code,
    message: failure.message,
    ...(failure.issues !== undefined ? { issues: failure.issues } : {}),
  };
}

function reportFailure(io: RevisionCommandIO, failure: CreationFailure): void {
  io.err(`CodeTour: revision refused (${failure.code}): ${failure.message}`);
  for (const issue of failure.issues ?? []) {
    io.err(`CodeTour: ${issue.path}: ${issue.message}`);
  }
}

// Run the revision command. Returns the process exit code; nothing is written
// to stdout except the single result document.
export async function runReviseTourCommand(
  argv: string[],
  io: RevisionCommandIO = consoleIO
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
    const workspaceRoot = resolveWorkspace(parsed.workspace as string);
    const proposal = await readProposal(parsed.proposal);
    const result = await reviseTour({
      workspaceRoot,
      tour: parsed.tour as string,
      proposal,
      dryRun: parsed.dryRun,
      fingerprint: parsed.fingerprint?.trim().toLowerCase(),
    });
    if (!result.ok) {
      io.out(JSON.stringify(failureDocument(result)));
      reportFailure(io, result);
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
    return EXIT_REVISED;
  } catch (error) {
    if (error instanceof RevisionUsageError) {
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
      reportFailure(io, failure);
      return EXIT_REFUSED;
    }
    // Anything else is an IO failure on the command line's own inputs — an
    // unreadable or unparsable Tour file, a stored commit that no longer
    // resolves, a failed write. Exit 2 promises no result document: the Tour
    // was not revised, and stderr says why.
    io.err(`CodeTour: ${error instanceof Error ? error.message : String(error)}`);
    if (error instanceof Error && error.stack !== undefined) {
      io.err(error.stack);
    }
    return EXIT_USAGE;
  }
}
