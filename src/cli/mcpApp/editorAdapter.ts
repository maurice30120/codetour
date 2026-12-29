import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Trusted Host configuration for the MCP App's per-surface Editor Adapters.
 * The model and the View never supply this declaration: it arrives only in the
 * server environment prepared by the Host registration.
 */

export interface EditorAdapter {
  readonly type: "vscode-cli";
  readonly command: string;
  /** Trusted arguments, ending in `--goto`; the validated location is appended. */
  readonly args: readonly string[];
}

export const EDITOR_ADAPTER_ENV = "CODETOUR_EDITOR_ADAPTER";

function invalid(detail: string): Error {
  return new Error(`Invalid ${EDITOR_ADAPTER_ENV}: ${detail}`);
}

/** Reads the one declared adapter, failing closed on every malformed shape. */
export function declaredEditorAdapter(env: NodeJS.ProcessEnv = process.env): EditorAdapter | undefined {
  const raw = env[EDITOR_ADAPTER_ENV];
  if (raw === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw invalid("expected a JSON object.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid("expected a JSON object.");
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(",") !== "args,command,type") {
    throw invalid("expected exactly type, command and args; shell and other keys are not accepted.");
  }
  if (record.type !== "vscode-cli") {
    throw invalid("unknown adapter type; expected \"vscode-cli\".");
  }
  if (typeof record.command !== "string" || record.command.length === 0 || record.command.includes("\0")) {
    throw invalid("command must be a non-empty string without NUL bytes.");
  }
  if (!Array.isArray(record.args) ||
      record.args.some(argument => typeof argument !== "string" || argument.includes("\0")) ||
      record.args[record.args.length - 1] !== "--goto") {
    throw invalid("args must be strings ending in \"--goto\".");
  }
  return {
    type: "vscode-cli",
    command: record.command,
    args: [...record.args] as string[]
  };
}

/**
 * Opens one server-derived Host file URL through the declared VS Code CLI.
 * The URL and line come from the current reading, never from tool input. Both
 * lexical and native-real paths must stay inside the canonical workspace; an
 * absent line means line 1 for a diff side. Only a zero CLI exit resolves.
 */
export async function openWithEditorAdapter(
  adapter: EditorAdapter,
  workspace: string,
  url: string,
  line: number | undefined
): Promise<void> {
  let absolute: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "file:") throw new Error("not a file URL");
    absolute = fileURLToPath(parsed);
  } catch {
    throw new Error("The editor adapter accepts only a validated Host file URL.");
  }
  const relative = path.relative(workspace, absolute);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error("The editor target is outside the canonical Tour Workspace.");
  }
  let canonicalWorkspace: string;
  let canonicalTarget: string;
  try {
    canonicalWorkspace = realpathSync.native(workspace);
    canonicalTarget = realpathSync.native(absolute);
  } catch {
    throw new Error("The editor target is not an existing file inside the canonical Tour Workspace.");
  }
  const canonicalRelative = path.relative(canonicalWorkspace, canonicalTarget);
  if (!canonicalRelative || canonicalRelative === ".." ||
      canonicalRelative.startsWith(".." + path.sep) || path.isAbsolute(canonicalRelative)) {
    throw new Error("The editor target is outside the canonical Tour Workspace.");
  }
  try {
    if (!statSync(canonicalTarget).isFile()) throw new Error("not a file");
  } catch {
    throw new Error("The editor target is not an existing file inside the canonical Tour Workspace.");
  }
  absolute = canonicalTarget;
  const position = line === undefined ? 1 : line;
  if (!Number.isSafeInteger(position) || position < 1) {
    throw new Error("The editor target carries an invalid line position.");
  }
  const location = `${absolute}:${position}`;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(adapter.command, [...adapter.args, location], {
      cwd: workspace,
      shell: false,
      stdio: "ignore",
      windowsHide: true
    });
    child.once("error", reject);
    child.once("close", code => {
      if (code === 0) resolve();
      else reject(new Error(`The declared editor CLI exited ${code === null ? "without a code" : `with code ${code}`}.`));
    });
  });
}
