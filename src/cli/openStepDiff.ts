/**
 * The Step Diff Link's opening: what a click on the link would launch, and the
 * one place a process is ever touched (spec #428, ticket #433).
 *
 * The decision is pure and asserted in process: the editor's own CLI, with the
 * two materialised sides and the Step's line carried by the arrival argument.
 * Only the executor below reaches an operating system, exactly as the
 * Open-in-VS Code decision of ticket #244 does, so a caller can plan without
 * opening anything and a test can read the argv a real launch would run.
 *
 * What is measured, on Zed 1.33.0, and what it costs the design: the CLI's
 * `--diff` takes paths and nothing else — a Git reference is refused with
 * `error: --diff path does not exist` and exit 1 — so both sides must be
 * materialised before the click; `-e` is passed because reuse is not this
 * machine's default (`cli_default_open_behavior` is `new_window`, while the CLI's
 * own default is `existing_window`); a position is accepted on the arrival
 * argument, which is the side a reader's Step anchors. ADR 0048 records the
 * measurement that no click can perform this launch, and why the plan therefore
 * reaches the reader as a command instead.
 */
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { messageOf } from "codetour-agent-management";

/** The message a machine without the editor's CLI reads, once, verbatim. */
export const ZED_UNAVAILABLE_MESSAGE =
  "Zed is not reachable: the 'zed' command was not found on PATH.";

/** One OS-level launch the plan's executor performs. */
export interface StepDiffInvocation {
  command: string;
  args: string[];
}

/**
 * What opening a Step's comparison means: one launch, or the sentence that says
 * why it cannot happen. An unavailable plan carries a message a reader can act
 * on and launches nothing at all.
 */
export type OpenStepDiffPlan =
  | { kind: "launch"; invocations: StepDiffInvocation[] }
  | { kind: "unavailable"; message: string };

/**
 * The opening decision for one materialised comparison.
 *
 * The base side comes first because the convention every reader shares puts the
 * base on the left; each side is a real file path, since the editor takes no
 * reference and no blob. `line` is the Step's 1-based anchor on the arrival
 * side, and a Step without one opens the comparison at its top.
 */
export function planOpenStepDiff(input: {
  /** Whether the editor's CLI answers on this machine. */
  zedAvailable: boolean;
  /** The absolute path of the materialised base side. */
  basePath: string;
  /** The absolute path of the materialised arrival side. */
  arrivalPath: string;
  /** The Step's 1-based line on the arrival side, when it declares one. */
  line?: number;
}): OpenStepDiffPlan {
  if (!input.zedAvailable) {
    return { kind: "unavailable", message: ZED_UNAVAILABLE_MESSAGE };
  }
  const arrival = input.line ? input.arrivalPath + ":" + input.line : input.arrivalPath;
  return {
    kind: "launch",
    invocations: [
      { command: "zed", args: [ "-e", "--diff", input.basePath, arrival ] }
    ]
  };
}

/** The executor's seams; the default runs the real `zed` CLI. */
export interface StepDiffExecutionDeps {
  /** One invocation; resolves on exit 0, rejects otherwise (ENOENT included). */
  spawn: (command: string, args: string[]) => Promise<void>;
}

/**
 * Runs the plan's launch. This is the only function in the Step Diff Link that
 * touches a process: everything above it is a decision, so a Host, a command and
 * a test all reach the same argv.
 */
export async function executeOpenStepDiffPlan(
  plan: OpenStepDiffPlan,
  deps?: Partial<StepDiffExecutionDeps>
): Promise<void> {
  if (plan.kind === "unavailable") throw new Error(plan.message);
  const launch = { ...defaultExecutionDeps(), ...deps };
  for (const invocation of plan.invocations) {
    try {
      await launch.spawn(invocation.command, invocation.args);
    } catch (error) {
      const failure = error as Error & { code?: string };
      if (failure.code === "ENOENT") throw new Error(ZED_UNAVAILABLE_MESSAGE);
      throw new Error("The diff opening failed: " + messageOf(failure));
    }
  }
}

function defaultExecutionDeps(): StepDiffExecutionDeps {
  return {
    spawn: (command, args) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(command, args, { detached: true, stdio: "ignore" });
        child.once("error", reject);
        child.once("exit", (code, signal) =>
          code === 0 ? resolve() : reject(new Error("Launcher exited with " + (signal || code)))
        );
      })
  };
}

/**
 * Whether the editor's CLI answers — the same probe shape the VS Code opening
 * uses, so both launchers fail the same way on a machine that has neither.
 */
export async function isZedReachable(): Promise<boolean> {
  try {
    const version = await promisify(execFile)("zed", [ "--version" ], {
      timeout: 10000,
      windowsHide: true
    });
    return version.stdout.trim().length > 0;
  } catch {
    return false;
  }
}
