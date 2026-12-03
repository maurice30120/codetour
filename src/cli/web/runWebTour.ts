import { messageOf } from "codetour-agent-management";
import type { CodeTour } from "../../store";
import { resolveTourSelection } from "../tourResolution";
import { startWebReader } from "./server";

export interface RunWebTourOptions {
  /** The workspace root fixed at launch: the Git root of the current directory. */
  root: string;
  tours: CodeTour[];
  /** The Tour `--internal-tour-id` already resolved, when it was given. */
  selected?: CodeTour;
  /** The positional Tour title or file name, when it was given. */
  requested?: string;
  /** False for `--no-open`: the URL is printed either way. */
  open: boolean;
  /** Opens the printed URL; the caller passes the CLI's browser launcher. */
  openBrowser: (url: string) => Promise<void>;
}

const STOP_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * The Tour the page opens on. The page lists every Tour, so a bare command
 * opens on the first one and only an explicit title can be ambiguous;
 * resolving a one-Tour list keeps the shared "no Tour" error wording.
 */
function openingTour(tours: CodeTour[], requested?: string): CodeTour {
  return requested ? resolveTourSelection(tours, requested) : resolveTourSelection(tours.slice(0, 1));
}

/**
 * `codetour --renderer web`: one process, one reader. The server stops on the
 * page's Quit button and on Ctrl+C, SIGINT, SIGTERM and SIGHUP, and the CLI
 * returns as soon as it has, releasing whatever the reader holds.
 */
export async function runWebTour(options: RunWebTourOptions): Promise<void> {
  const tour = options.selected ?? openingTour(options.tours, options.requested);
  const reader = await startWebReader({
    root: options.root,
    tours: options.tours,
    tour
  });
  console.log("CodeTour: web reader listening on " + reader.url);
  if (options.open) {
    try {
      await options.openBrowser(reader.url);
    } catch (error) {
      // A missing or blocked browser launcher must not end the reading: the
      // URL above is the documented fallback.
      console.error("CodeTour: could not open the default browser: " + messageOf(error));
    }
  }
  const stop = () => void reader.close();
  for (const signal of STOP_SIGNALS) process.once(signal, stop);
  try {
    await reader.stopped;
  } finally {
    for (const signal of STOP_SIGNALS) process.removeListener(signal, stop);
  }
  console.log("CodeTour: web reader stopped.");
}
