import { promises as fs } from "fs";
import { createContext } from "codetour-tour-generation";
import type { CreationFailure } from "codetour-tour-generation";

// The plumbing the proposal commands share. `create-project-tour`,
// `create-changes-tour` and `revise-tour` all name a workspace, read one
// untrusted JSON proposal from a file or standard input, and answer with one
// JSON result document under one exit-code contract. That part is identical, so
// it lives here once; each command keeps what is its own — its usage text, its
// option set, its result document and how it reports a failure.
//
// A usage or IO failure is exit 2 with stderr only. A proposal or a rule
// refusal is exit 1 with a failure document on stdout. Success is exit 0.

export const EXIT_OK = 0;
export const EXIT_REFUSED = 1;
export const EXIT_USAGE = 2;

export interface ProposalCommandIO {
  out: (text: string) => void;
  err: (text: string) => void;
}

export const CONSOLE_IO: ProposalCommandIO = {
  out: text => console.log(text),
  err: text => console.error(text),
};

/** A usage or IO failure: the command line itself is unusable, so nothing was attempted. */
export class ProposalUsageError extends Error {}

/** The proposal was read but is not JSON: the call was well formed, its content is not. */
export class ProposalSyntaxError extends Error {}

/** The options one proposal command accepts. */
export interface ProposalOptionSpec {
  /** Options that take a value, spelled as the user types them (`--workspace`). */
  valueOptions: readonly string[];
  /** Options that are only a presence flag (`--dry-run`). */
  flags?: readonly string[];
}

export interface ParsedProposalArguments {
  help: boolean;
  /** The value of each value option given, by option name. */
  values: Map<string, string>;
  /** The flags that were present. */
  flags: Set<string>;
}

// The arguments are parsed here rather than by the option framework: the
// proposal commands own their exit codes and their diagnostics.
export function parseProposalArguments(
  argv: readonly string[],
  spec: ProposalOptionSpec
): ParsedProposalArguments {
  const flagOptions = spec.flags ?? [];
  const parsed: ParsedProposalArguments = { help: false, values: new Map(), flags: new Set() };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      parsed.help = true;
    } else if (flagOptions.includes(argument)) {
      parsed.flags.add(argument);
    } else if (spec.valueOptions.includes(argument)) {
      const value = argv[index + 1];
      // A lone "-" is a value (standard input), never an option.
      if (value === undefined || (value.startsWith("-") && value !== "-")) {
        throw new ProposalUsageError(`Missing value for ${argument}.`);
      }
      parsed.values.set(argument, value);
      index++;
    } else if (spec.valueOptions.some(option => argument.startsWith(`${option}=`))) {
      const separator = argument.indexOf("=");
      const value = argument.slice(separator + 1);
      if (value.trim() === "") {
        throw new ProposalUsageError(`Missing value for ${argument.slice(0, separator)}.`);
      }
      parsed.values.set(argument.slice(0, separator), value);
    } else if (argument.startsWith("-") && argument !== "-") {
      throw new ProposalUsageError(`Unknown option: ${argument}.`);
    } else {
      throw new ProposalUsageError(`Unexpected argument: ${argument}.`);
    }
  }
  return parsed;
}

/**
 * The value of a required option, or the usage error that names it. The message
 * is the command's own: each one spells the placeholder of its options.
 */
export function requireValue(
  parsed: ParsedProposalArguments,
  option: string,
  message: string
): string {
  const value = parsed.values.get(option);
  if (value === undefined) {
    throw new ProposalUsageError(message);
  }
  return value;
}

// The workspace is an explicit argument on every proposal command: the rules
// canonicalize it, and an unusable directory is a usage failure rather than a
// rejected proposal.
export function resolveWorkspace(value: string): string {
  try {
    return createContext(value).root;
  } catch {
    throw new ProposalUsageError(`--workspace is not an accessible directory: ${value}`);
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
      throw new ProposalUsageError(
        "No proposal on standard input; pass --proposal <file> or pipe the JSON proposal."
      );
    }
    return readStandardInput();
  }
  try {
    return await fs.readFile(source, "utf8");
  } catch (error) {
    throw new ProposalUsageError(
      `Unable to read the proposal file ${source}: ${(error as Error).message}`
    );
  }
}

/** Read the proposal from a file or standard input and parse it as JSON. */
export async function readProposal(source: string | undefined): Promise<unknown> {
  const text = await readProposalText(source);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ProposalSyntaxError(`The proposal is not valid JSON: ${(error as Error).message}`);
  }
}

/** The failure a refusal prints on stdout: one document, no success field. */
export function failureDocument(failure: CreationFailure): Record<string, unknown> {
  return {
    ok: false,
    code: failure.code,
    message: failure.message,
    ...(failure.issues !== undefined ? { issues: failure.issues } : {}),
  };
}

/**
 * Print a refusal on stderr, under the noun the command reports it as
 * (`creation` or `revision`), then one line per issue.
 */
export function reportFailure(
  io: ProposalCommandIO,
  noun: string,
  failure: CreationFailure
): void {
  io.err(`CodeTour: ${noun} refused (${failure.code}): ${failure.message}`);
  for (const issue of failure.issues ?? []) {
    io.err(`CodeTour: ${issue.path}: ${issue.message}`);
  }
}
