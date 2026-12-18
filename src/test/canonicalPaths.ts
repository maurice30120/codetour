/**
 * Whether one path lies strictly inside a directory, both compared in the one
 * canonical form — the file system's own answer (`canonicalWorkspacePath`,
 * re-exported by src/core/workspacePath.ts) — because a symlinked temporary
 * directory, a Windows short name or a case difference would otherwise fake a
 * mismatch (spec #446, ticket #448).
 */
import * as path from "node:path";
import { canonicalWorkspacePath } from "../core/workspacePath";

/** Whether `child` lies strictly inside `directory`, both in canonical form. */
export function canonicalPathInside(child: string, directory: string): boolean {
  return canonicalWorkspacePath(child).startsWith(canonicalWorkspacePath(directory) + path.sep);
}
