/**
 * The workspace a reading surface opens, and the Tours it holds.
 *
 * Tour discovery used to live inside the CLI's root action, where only the
 * terminal, html, VS Code and web renderers could reach it. The ACP façade
 * opens a workspace too — from the directory the Host names, not from the
 * process's own — so the Git root and the discovery rule live here instead, and
 * every surface that lists a workspace's Tours runs this one implementation.
 * A Tour that no discovery reads is a Tour no surface can invent.
 */
import { execFileSync } from "child_process";
import { promises as fs } from "fs";
import * as path from "path";
import { pathToFileURL } from "url";
import type { CodeTour } from "../store";
import { discoverToursFromRoot, visibleTours } from "../core/tourDiscovery";

/** The root of the Git worktree `cwd` belongs to. */
export function repositoryRoot(cwd: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd, encoding: "utf8", stdio: [ "ignore", "pipe", "ignore" ]
    }).trim();
  } catch {
    throw new Error("Not inside a Git worktree. Run codetour from a Git repository.");
  }
}

/**
 * Every Tour `root` holds, as the readers list them: the sub-Tour directories
 * and the main Tour files of the shared discovery, plus the directory a VS Code
 * user configured, sorted by title and filtered by each Tour's own visibility.
 */
export async function discoverWorkspaceTours(root: string): Promise<CodeTour[]> {
  let customDirectory: string | undefined;
  try {
    const settings = JSON.parse(await fs.readFile(path.join(root, ".vscode", "settings.json"), "utf8"));
    if (typeof settings["codetour.customTourDirectory"] === "string") {
      customDirectory = settings["codetour.customTourDirectory"];
    }
  } catch {
    // A VS Code user setting is unavailable to the autonomous reader.
  }

  const tours = await discoverToursFromRoot(root, {
    join: path.join,
    read: uri => fs.readFile(uri, "utf8"),
    list: async uri => (await fs.readdir(uri, { withFileTypes: true })).map(entry => ({
      name: entry.name,
      isDirectory: entry.isDirectory()
    })),
    id: uri => pathToFileURL(uri).toString()
  }, customDirectory);
  return visibleTours(tours, {
    isLinux: process.platform === "linux",
    isMac: process.platform === "darwin",
    isWindows: process.platform === "win32",
    isWeb: false
  });
}
