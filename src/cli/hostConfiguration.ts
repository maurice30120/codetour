import { spawn } from "child_process";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/server";
import * as acp from "@agentclientprotocol/sdk";
import { CODETOUR_GRAPHICAL_MCP_SERVER_NAME, messageOf } from "codetour-agent-management";
import { codetourLauncher, isPortableLauncher, verifyLauncher } from "./agentIntegrations";
import type { SelectionSession } from "./agentSelection";
import { repositoryRoot } from "./workspaceTours";
import { EDITOR_ADAPTER_ENV } from "./mcpApp/editorAdapter";

// Host registration proposals (ticket #472, spec #457 decision 8).
//
// The CLI proposes the registrations a Host reads — the MCP Apps reader for
// VS Code, the ACP agent for Zed — displays the exact changes before any
// approval, and writes nothing when the user refuses. A proposal is planned
// against the real configuration file without writing it: a fresh file, an
// existing file with third-party settings, an entry that is already current,
// and a conflicting entry are four different plans, and only the first two
// carry a writable change. Removal (below) deletes only an entry this CLI can
// prove it owns — one that deep-equals the entry it would write today — and
// preserves and reports everything else (ADR 0038 ownership philosophy).

export type ProposalState = "ready" | "current" | "conflict" | "capability-absent" | "blocked";

export interface ProposalPlan {
  id: string;
  host: string;
  protocol: "mcp" | "acp";
  displayName: string;
  state: ProposalState;
  detail: string;
  file?: string;
  keyPath?: string[];
  /** The exact entry a ready plan would write. */
  entry?: unknown;
  /** The differing entry a conflict found; never overwritten. */
  existing?: unknown;
}

export type LaunchStatus = "verified" | "failed" | "not-run";

export interface LaunchCheck {
  id: string;
  status: LaunchStatus;
  detail: string;
}

export interface HostSetupReport {
  plans: ProposalPlan[];
  applied: string[];
  refused: boolean;
  launch: LaunchCheck[];
  errors: string[];
  exitCode: number;
}

export interface HostRemoveReport {
  results: Array<{
    id: string;
    state: "removed" | "absent" | "modified" | "capability-absent" | "blocked";
    detail: string;
  }>;
  errors: string[];
  exitCode: number;
}

// ---------------------------------------------------------------------------
// JSON configuration file core
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Structural equality over JSON values: key order and spacing never matter. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every(key => key in b && deepEqual(a[key], b[key]));
  }
  return false;
}

// A missing file means "no configuration yet": the proposal creates its own.
// Anything unreadable or unparseable refuses before the first write, so no
// existing setting can be lost.
async function readJsonObject(file: string): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(
      `Could not read ${file} (${messageOf(error)}). ` +
      "Fix its path or permissions and run the command again; the file was left untouched."
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `${file} is not a JSON document; fix it before running the command again ` +
      "so no existing setting is lost. The file was left untouched."
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      `${file} is not a JSON object; fix it before running the command again ` +
      "so no existing setting is lost. The file was left untouched."
    );
  }
  return parsed;
}

function getAtKeyPath(document: Record<string, unknown>, keyPath: string[]): unknown {
  let current: unknown = document;
  for (const key of keyPath) {
    if (!isPlainObject(current)) return undefined;
    current = current[key];
  }
  return current;
}

// An intermediate key that exists but is not an object would be clobbered by a
// write: that is a conflict to report, never to overwrite.
function intermediateBlocker(
  document: Record<string, unknown>, keyPath: string[], file: string
): string | undefined {
  let current: unknown = document;
  for (let index = 0; index < keyPath.length - 1; index++) {
    if (!isPlainObject(current)) return undefined;
    const next = current[keyPath[index]];
    if (next === undefined) return undefined;
    if (!isPlainObject(next)) {
      return `${keyPath.slice(0, index + 1).join(".")} in ${file} is not an object; it was left untouched.`;
    }
    current = next;
  }
  return undefined;
}

interface PlanTarget {
  file: string;
  keyPath: string[];
  entry: unknown;
}

function planJsonEntry(
  base: { id: string; host: string; protocol: "mcp" | "acp"; displayName: string },
  target: PlanTarget
): Promise<ProposalPlan> {
  return readJsonObject(target.file).then(document => {
    const blocker = intermediateBlocker(document, target.keyPath, target.file);
    if (blocker) {
      return { ...base, state: "conflict" as const, detail: blocker, file: target.file, keyPath: target.keyPath };
    }
    const existing = getAtKeyPath(document, target.keyPath);
    if (existing === undefined) {
      return {
        ...base, state: "ready" as const,
        detail: `Add ${target.keyPath.join(".")} to ${target.file}.`,
        file: target.file, keyPath: target.keyPath, entry: target.entry
      };
    }
    if (deepEqual(existing, target.entry)) {
      return {
        ...base, state: "current" as const,
        detail: `${target.keyPath.join(".")} in ${target.file} is already present and current.`,
        file: target.file, keyPath: target.keyPath, entry: target.entry
      };
    }
    return {
      ...base, state: "conflict" as const,
      detail: `${target.keyPath.join(".")} in ${target.file} already holds a different entry; it will not be overwritten.`,
      file: target.file, keyPath: target.keyPath, entry: target.entry, existing
    };
  }).catch(error => ({
    ...base, state: "blocked" as const, detail: messageOf(error), file: target.file, keyPath: target.keyPath
  }));
}

// Write one planned entry, re-reading the file first: only a key that is
// still absent (or already equal) is written, so an edit made between the
// display and the approval is never overwritten. Every other key in the
// document is preserved; a file that already holds exactly these bytes is
// left in place.
async function applyJsonEntry(target: PlanTarget): Promise<"written" | "current" | "conflict"> {
  const document = await readJsonObject(target.file);
  const blocker = intermediateBlocker(document, target.keyPath, target.file);
  if (blocker) return "conflict";
  const existing = getAtKeyPath(document, target.keyPath);
  if (existing !== undefined) return deepEqual(existing, target.entry) ? "current" : "conflict";
  let current: Record<string, unknown> = document;
  for (let index = 0; index < target.keyPath.length - 1; index++) {
    const key = target.keyPath[index];
    if (!isPlainObject(current[key])) current[key] = {};
    current = current[key] as Record<string, unknown>;
  }
  current[target.keyPath[target.keyPath.length - 1]] = target.entry;
  const content = `${JSON.stringify(document, null, 2)}\n`;
  const before = await fs.readFile(target.file, "utf8").catch(() => undefined);
  if (before === content) return "written";
  await fs.mkdir(path.dirname(target.file), { recursive: true });
  await fs.writeFile(target.file, content, "utf8");
  if (await fs.readFile(target.file, "utf8") !== content) {
    throw new Error(`Could not verify ${target.file} after writing.`);
  }
  return "written";
}

// ---------------------------------------------------------------------------
// The proposal registry
// ---------------------------------------------------------------------------

interface HostRegistrationProposal {
  id: string;
  host: string;
  protocol: "mcp" | "acp";
  displayName: string;
  plan(cwd: string): Promise<ProposalPlan>;
}

function proposalBase(proposal: HostRegistrationProposal) {
  return {
    id: proposal.id, host: proposal.host, protocol: proposal.protocol, displayName: proposal.displayName
  };
}

// The VS Code MCP Apps reader: the workspace-root `.mcp.json` server entry the
// Host reads, launching the shipped `codetour mcp-app serve --stdio` entry
// (ticket #471) against this workspace. The shape matches the documented
// template in experiments/mcp-apps/VSCODE.md. The registration key is the one
// canonical server name shared with the #461 relay guard and the Copilot
// launch entry (spec #457 follow-up) — never a duplicated literal.
const VSCODE_MCP_SERVER_KEY = CODETOUR_GRAPHICAL_MCP_SERVER_NAME;

function vscodeMcpEntry(workspaceRoot: string): Record<string, unknown> {
  const launcher = codetourLauncher();
  // A GUI-launched Host (VS Code from the Dock or Spotlight) spawns this
  // server with the minimal launchd PATH, on which no agent CLI lives: the
  // Agent Catalogue resolves its fixed commands on PATH, so every profile
  // would report not-installed and no agent could ever be spawned. The
  // registration therefore records the PATH of the shell that performed the
  // setup — displayed in full, PATH included, before approval — so the
  // Host-launched server discovers and spawns the same agents a terminal
  // launch would. No machine path is hardcoded here: whatever PATH the
  // approving shell had is what is recorded, and the catalogue's commands,
  // arguments and read-only confinement are unchanged.
  const setupPath = process.env.PATH;
  return {
    type: "stdio",
    command: launcher.command,
    args: [...launcher.args, "mcp-app", "serve", "--stdio"],
    env: {
      CODETOUR_WORKSPACE: workspaceRoot,
      ...(setupPath !== undefined ? { PATH: setupPath } : {}),
      // Trusted Host configuration alone declares the per-surface editor
      // adapter. Stable uses `code`; Insiders can be recorded explicitly with
      // CODETOUR_VSCODE_CLI=code-insiders (or an absolute CLI path) at setup.
      [EDITOR_ADAPTER_ENV]: JSON.stringify({
        type: "vscode-cli",
        command: process.env.CODETOUR_VSCODE_CLI || "code",
        args: ["--goto"]
      })
    },
    tools: ["*"]
  };
}

const vscodeMcpProposal: HostRegistrationProposal = {
  id: "vscode-mcp",
  host: "vscode",
  protocol: "mcp",
  displayName: "Visual Studio Code — MCP Apps reader",
  async plan(cwd) {
    const base = proposalBase(this);
    let workspaceRoot: string;
    try {
      workspaceRoot = repositoryRoot(cwd);
    } catch (error) {
      return { ...base, state: "blocked", detail: messageOf(error) };
    }
    try {
      verifyLauncher("vscode", "codetour host setup vscode");
    } catch (error) {
      return { ...base, state: "blocked", detail: messageOf(error) };
    }
    return planJsonEntry(base, {
      file: path.join(workspaceRoot, ".mcp.json"),
      keyPath: ["mcpServers", VSCODE_MCP_SERVER_KEY],
      entry: vscodeMcpEntry(workspaceRoot)
    });
  }
};

// VS Code has no documented or verified surface for an external ACP agent
// (ticket #463 recorded the capability evidence): the absence is reported and
// nothing is ever written for it.
const vscodeAcpProposal: HostRegistrationProposal = {
  id: "vscode-acp",
  host: "vscode",
  protocol: "acp",
  displayName: "Visual Studio Code — ACP agent",
  async plan() {
    return {
      ...proposalBase(this),
      state: "capability-absent",
      detail:
        "VS Code has no documented or verified external ACP agent surface (ticket #463); " +
        "no ACP registration is written for it."
    };
  }
};

// The Zed ACP agent: the user settings.json `agent_servers` entry launching
// the shipped `codetour acp serve` entry (ticket #471). The shape matches
// Zed's documented external-agent configuration. The ACP façade receives the
// workspace from the Host session, so the entry needs no environment.
// `CODETOUR_ZED_SETTINGS` relocates the settings file for tests and unusual
// layouts, exactly like `CODETOUR_PI_SETTINGS` does for Pi.
const ZED_AGENT_KEY = "CodeTour";

function zedSettingsPath(): string {
  const override = process.env.CODETOUR_ZED_SETTINGS;
  if (override) return override;
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "Zed", "settings.json");
  }
  return path.join(os.homedir(), ".config", "zed", "settings.json");
}

function zedAcpEntry(): Record<string, unknown> {
  const launcher = codetourLauncher();
  return {
    type: "custom",
    command: launcher.command,
    args: [...launcher.args, "acp", "serve"]
  };
}

const zedAcpProposal: HostRegistrationProposal = {
  id: "zed-acp",
  host: "zed",
  protocol: "acp",
  displayName: "Zed — ACP agent",
  async plan() {
    const base = proposalBase(this);
    try {
      verifyLauncher("zed", "codetour host setup zed");
    } catch (error) {
      return { ...base, state: "blocked", detail: messageOf(error) };
    }
    return planJsonEntry(base, {
      file: zedSettingsPath(),
      keyPath: ["agent_servers", ZED_AGENT_KEY],
      entry: zedAcpEntry()
    });
  }
};

// Zed as an MCP Apps host is the independent evaluation of ticket #473, which
// is gated and has not run: the absence is reported and nothing is written.
const zedMcpProposal: HostRegistrationProposal = {
  id: "zed-mcp",
  host: "zed",
  protocol: "mcp",
  displayName: "Zed — MCP Apps reader",
  async plan() {
    return {
      ...proposalBase(this),
      state: "capability-absent",
      detail:
        "Zed MCP Apps support is the gated evaluation of ticket #473 and is not yet " +
        "supported by this CLI; no MCP registration is written for it."
    };
  }
};

const proposals: HostRegistrationProposal[] = [
  vscodeMcpProposal,
  vscodeAcpProposal,
  zedAcpProposal,
  zedMcpProposal
];

const HOSTS = [...new Set(proposals.map(proposal => proposal.host))];

/** Plan every proposal of one host, or of every host with `all`. */
export async function planHostRegistrations(hostId: string, cwd: string): Promise<ProposalPlan[]> {
  const selected = hostId === "all"
    ? proposals
    : proposals.filter(proposal => proposal.host === hostId);
  if (!selected.length) {
    throw new Error(`Unknown host: ${hostId}. Available hosts: ${HOSTS.join(", ")}, all.`);
  }
  const plans: ProposalPlan[] = [];
  for (const proposal of selected) plans.push(await proposal.plan(cwd));
  return plans;
}

// ---------------------------------------------------------------------------
// Launch verification: the registered entry, launched the way the Host would
// ---------------------------------------------------------------------------

// One raw NDJSON JSON-RPC handshake over the child's stdio — the first
// exchange every Host performs — with no SDK client in the production bundle.
// The process must answer the request, satisfy the check, and exit 0 when the
// channel closes (the #471 lifetime contract).
async function probeHandshake(options: {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  request: { method: string; params: unknown };
  check: (result: unknown) => string | undefined;
  notification?: { method: string };
}): Promise<{ ok: boolean; detail: string }> {
  const child = spawn(options.command, options.args, {
    env: options.env, cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true
  });
  let diagnostics = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { diagnostics += chunk; });
  try {
    const answered = await new Promise<{ ok: boolean; value?: unknown; problem?: string }>(resolve => {
      let buffer = "";
      const timer = setTimeout(
        () => resolve({ ok: false, problem: "timed out waiting for the handshake response" }),
        20_000
      );
      const finish = (result: { ok: boolean; value?: unknown; problem?: string }) => {
        clearTimeout(timer);
        resolve(result);
      };
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        let index = buffer.indexOf("\n");
        while (index >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf("\n");
          if (!line.trim()) continue;
          let message: { id?: unknown; result?: unknown; error?: unknown };
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          if (message?.id !== 1) continue;
          if (message.error !== undefined) {
            finish({ ok: false, problem: `the handshake was refused: ${JSON.stringify(message.error)}` });
          } else {
            finish({ ok: true, value: message.result });
          }
          return;
        }
      });
      child.once("error", error => finish({ ok: false, problem: messageOf(error) }));
      child.once("exit", code => finish({ ok: false, problem: `the process exited ${code} before answering` }));
      child.stdin.on("error", error => finish({ ok: false, problem: messageOf(error) }));
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, ...options.request })}\n`);
      } catch (error) {
        finish({ ok: false, problem: messageOf(error) });
      }
    });
    if (!answered.ok) return { ok: false, detail: answered.problem ?? "the handshake failed" };
    const problem = options.check(answered.value);
    if (problem) return { ok: false, detail: problem };
    if (options.notification) {
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...options.notification })}\n`);
      } catch {
        // The channel is already closing; the exit check below reports it.
      }
    }
    const exitCode = await new Promise<number | null>(resolve => {
      if (child.exitCode !== null) return resolve(child.exitCode);
      const timer = setTimeout(() => resolve(null), 10_000);
      child.once("exit", code => {
        clearTimeout(timer);
        resolve(code);
      });
      child.stdin.end();
    });
    if (exitCode === null) {
      return { ok: false, detail: "the process did not exit when the channel closed" };
    }
    if (exitCode !== 0) {
      return {
        ok: false,
        detail: `the process exited ${exitCode} when the channel closed` +
          (diagnostics.trim() ? `: ${diagnostics.trim()}` : "")
      };
    }
    return { ok: true, detail: "the handshake was answered and the process exited 0 when the channel closed" };
  } finally {
    child.kill("SIGKILL");
  }
}

/**
 * Launch the entry a plan wrote (or found current) exactly as the Host would
 * read it from the configuration file, and complete the protocol handshake
 * the Host performs first: MCP `initialize` for the reader, ACP `initialize`
 * for the agent. A portable recorded launcher cannot be probed from here;
 * that is reported as not-run, never as a pass.
 */
export async function verifyRegistrationLaunch(plan: ProposalPlan, cwd: string): Promise<LaunchCheck> {
  const base = { id: plan.id };
  if (plan.state !== "ready" && plan.state !== "current") {
    return { ...base, status: "not-run", detail: "no entry is registered to launch" };
  }
  if (isPortableLauncher(codetourLauncher())) {
    return {
      ...base, status: "not-run",
      detail: "the recorded launcher is the portable 'codetour' command; the Host session that runs it verifies the launch"
    };
  }
  const entry = (plan.entry ?? {}) as { command?: unknown; args?: unknown; env?: unknown };
  const command = String(entry.command);
  const args = Array.isArray(entry.args) ? entry.args.map(arg => String(arg)) : [];
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (isPlainObject(entry.env)) {
    for (const [key, value] of Object.entries(entry.env)) {
      if (typeof value === "string") env[key] = value;
    }
  }
  if (plan.protocol === "mcp") {
    const probe = await probeHandshake({
      command, args, env, cwd,
      request: {
        method: "initialize",
        params: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "codetour-host-setup", version: "0" }
        }
      },
      check: result => {
        const name = (result as { serverInfo?: { name?: unknown } } | undefined)?.serverInfo?.name;
        return name === "codetour" ? undefined : `unexpected initialize result: ${JSON.stringify(result)}`;
      },
      notification: { method: "notifications/initialized" }
    });
    return {
      ...base,
      status: probe.ok ? "verified" : "failed",
      detail: probe.ok
        ? `MCP initialize answered by the "codetour" server; ${probe.detail}`
        : `MCP launch failed: ${probe.detail}`
    };
  }
  const probe = await probeHandshake({
    command, args, env, cwd,
    request: {
      method: "initialize",
      params: {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: true }, session: { configOptions: {} } }
      }
    },
    check: result => {
      const name = (result as { agentInfo?: { name?: unknown } } | undefined)?.agentInfo?.name;
      return name === "codetour" ? undefined : `unexpected initialize result: ${JSON.stringify(result)}`;
    }
  });
  return {
    ...base,
    status: probe.ok ? "verified" : "failed",
    detail: probe.ok
      ? `ACP initialize answered by the "codetour" agent; ${probe.detail}`
      : `ACP launch failed: ${probe.detail}`
  };
}

// ---------------------------------------------------------------------------
// Setup: display, approve, apply
// ---------------------------------------------------------------------------

function indented(value: unknown, prefix: string): string {
  return JSON.stringify(value, null, 2).split("\n").map(line => prefix + line).join("\n");
}

const VSCODE_MCP_PRIVACY_WARNING =
  "WARNING: The proposed .mcp.json entry contains machine-specific PATH and workspace data " +
  "and must not be committed to source control. Keep this entry local to this machine.";

function printPlan(print: (line: string) => void, plan: ProposalPlan): void {
  const label = `[${plan.protocol}] ${plan.displayName}`;
  switch (plan.state) {
    case "ready":
      print(`  ${label}: ready`);
      if (plan.id === "vscode-mcp") {
        // Accepted POC privacy judgement: the approval-gated setup-shell PATH
        // remains in the workspace entry, but the machine-specific data is
        // called out before the reader can approve or write it.
        print(`    ${VSCODE_MCP_PRIVACY_WARNING}`);
      }
      print(`    File: ${plan.file}`);
      print(`    Add ${plan.keyPath?.join(".")}:`);
      print(indented(plan.entry, "      "));
      break;
    case "current":
      print(`  ${label}: already current — ${plan.detail}`);
      break;
    case "conflict":
      print(`  ${label}: CONFLICT — ${plan.detail}`);
      if (plan.existing !== undefined) print(indented(plan.existing, "      "));
      break;
    case "capability-absent":
      print(`  ${label}: capability absent — ${plan.detail}`);
      break;
    case "blocked":
      print(`  ${label}: blocked — ${plan.detail}`);
      break;
  }
}

/** Display every plan under one title, through any line printer. */
export function printHostPlans(print: (line: string) => void, title: string, plans: ProposalPlan[]): void {
  print(title);
  for (const plan of plans) printPlan(print, plan);
}

/** Plan every proposal of every host, for `host list`. */
export async function runHostList(cwd: string = process.cwd()): Promise<{ plans: ProposalPlan[]; errors: string[] }> {
  try {
    return { plans: await planHostRegistrations("all", cwd), errors: [] };
  } catch (error) {
    return { plans: [], errors: [messageOf(error)] };
  }
}

/** Display a removal report, through any line printer. */
export function printHostRemoval(print: (line: string) => void, hostId: string, report: HostRemoveReport): void {
  print(`Host registration removal (${hostId}):`);
  for (const result of report.results) {
    print(`  ${result.id}: ${result.state} — ${result.detail}`);
  }
  for (const error of report.errors) print(`  error: ${error}`);
}

/**
 * Propose the registrations of one host: display the exact changes, ask for
 * one approval, and write only what was approved. A refusal — any answer but
 * an explicit yes, or the end of input — mutates nothing. Without an
 * interactive terminal the plan is still displayed, but nothing can be
 * approved, so nothing is written.
 */
export async function runHostSetup(
  hostId: string, session: SelectionSession, cwd: string = process.cwd()
): Promise<HostSetupReport> {
  const report: HostSetupReport = {
    plans: [], applied: [], refused: false, launch: [], errors: [], exitCode: 0
  };
  let plans: ProposalPlan[];
  try {
    plans = await planHostRegistrations(hostId, cwd);
  } catch (error) {
    report.errors.push(messageOf(error));
    report.exitCode = 1;
    return report;
  }
  report.plans = plans;
  printHostPlans(session.print, `Host registration proposal (${hostId}):`, plans);
  const writable = plans.filter(plan => plan.state === "ready");
  const problems = plans.filter(plan => plan.state === "conflict" || plan.state === "blocked");
  if (!writable.length) {
    session.print(
      problems.length
        ? "Nothing was written: every proposal is conflicted or blocked (see above)."
        : "Nothing to change: every supported registration is already current."
    );
    report.exitCode = problems.length ? 1 : 0;
    return report;
  }
  if (!session.interactive) {
    report.errors.push(
      "Approving host registration changes needs an interactive terminal. " +
      "Re-run in a terminal to approve the displayed changes, or edit the configuration file yourself; nothing was written."
    );
    report.exitCode = 1;
    return report;
  }
  const answer = await session.ask(`Apply the ${writable.length} proposed change(s)? [y/N] `);
  const approved = typeof answer === "string" && /^(y|yes)$/i.test(answer.trim());
  if (!approved) {
    report.refused = true;
    session.print("Refused; no file was changed.");
    return report;
  }
  for (const plan of writable) {
    const outcome = await applyJsonEntry({
      file: plan.file as string, keyPath: plan.keyPath as string[], entry: plan.entry
    });
    if (outcome === "conflict") {
      report.errors.push(
        `${plan.keyPath?.join(".")} in ${plan.file} changed since the proposal was displayed; it was left untouched.`
      );
      report.exitCode = 1;
      continue;
    }
    report.applied.push(plan.id);
    session.print(`Applied ${plan.keyPath?.join(".")} in ${plan.file}.`);
    // The registration is verified by launching the entry the Host would read.
    const check = await verifyRegistrationLaunch(plan, cwd);
    report.launch.push(check);
    session.print(`Launch check ${plan.id}: ${check.status} — ${check.detail}`);
    if (check.status === "failed") report.exitCode = 1;
  }
  if (problems.length) report.exitCode = 1;
  return report;
}

// ---------------------------------------------------------------------------
// Removal: only what this CLI can prove it owns
// ---------------------------------------------------------------------------

// Delete one managed entry, re-reading the file first: the entry must still
// deep-equal what this CLI writes, or it is preserved and reported. The
// parents the deletion empties are pruned, deepest first; a file that holds
// nothing but what this CLI wrote is removed with its entry, so a fresh setup
// removes cleanly. Every other key survives with its value.
async function removeJsonEntry(target: PlanTarget): Promise<"removed" | "absent" | "modified"> {
  const document = await readJsonObject(target.file);
  if (intermediateBlocker(document, target.keyPath, target.file)) return "modified";
  const existing = getAtKeyPath(document, target.keyPath);
  if (existing === undefined) return "absent";
  if (!deepEqual(existing, target.entry)) return "modified";
  const stack: Array<{ parent: Record<string, unknown>; key: string }> = [];
  let current: Record<string, unknown> = document;
  for (let index = 0; index < target.keyPath.length - 1; index++) {
    const key = target.keyPath[index];
    const next = current[key];
    if (!isPlainObject(next)) return "modified";
    stack.push({ parent: current, key });
    current = next;
  }
  delete current[target.keyPath[target.keyPath.length - 1]];
  for (let index = stack.length - 1; index >= 0; index--) {
    const { parent, key } = stack[index];
    const child = parent[key];
    if (isPlainObject(child) && Object.keys(child).length === 0) delete parent[key];
  }
  if (Object.keys(document).length === 0) {
    await fs.rm(target.file, { force: true });
    return "removed";
  }
  await fs.writeFile(target.file, `${JSON.stringify(document, null, 2)}\n`, "utf8");
  return "removed";
}

/**
 * Remove the registrations of one host — or of every host with `all` —
 * deleting only the entries that still deep-equal what this CLI would write
 * today. A user-modified entry, a conflicting entry and every third-party
 * setting are preserved and reported, never overwritten or deleted (the ADR
 * 0038 ownership philosophy: deleting bytes that are not provably ours is
 * worse than leaving a dead entry).
 */
export async function runHostRemove(
  hostId: string, cwd: string = process.cwd()
): Promise<HostRemoveReport> {
  const report: HostRemoveReport = { results: [], errors: [], exitCode: 0 };
  let plans: ProposalPlan[];
  try {
    plans = await planHostRegistrations(hostId, cwd);
  } catch (error) {
    report.errors.push(messageOf(error));
    report.exitCode = 1;
    return report;
  }
  for (const plan of plans) {
    const key = plan.keyPath?.join(".");
    switch (plan.state) {
      case "capability-absent":
        report.results.push({ id: plan.id, state: "capability-absent", detail: plan.detail });
        break;
      case "blocked":
        report.results.push({ id: plan.id, state: "blocked", detail: plan.detail });
        report.exitCode = 1;
        break;
      case "ready":
        report.results.push({
          id: plan.id, state: "absent",
          detail: `${key} is not present in ${plan.file}; nothing to remove.`
        });
        break;
      case "conflict":
        report.results.push({
          id: plan.id, state: "modified",
          detail: `${key} in ${plan.file} differs from the entry this CLI writes ` +
            "(a user modification or another installation); it was left untouched."
        });
        report.exitCode = 1;
        break;
      case "current": {
        let outcome: "removed" | "absent" | "modified";
        try {
          outcome = await removeJsonEntry({
            file: plan.file as string, keyPath: plan.keyPath as string[], entry: plan.entry
          });
        } catch (error) {
          report.results.push({ id: plan.id, state: "blocked", detail: messageOf(error) });
          report.exitCode = 1;
          break;
        }
        if (outcome === "removed") {
          report.results.push({
            id: plan.id, state: "removed", detail: `Removed ${key} from ${plan.file}.`
          });
        } else if (outcome === "absent") {
          report.results.push({
            id: plan.id, state: "absent", detail: `${key} is not present in ${plan.file}; nothing to remove.`
          });
        } else {
          report.results.push({
            id: plan.id, state: "modified",
            detail: `${key} in ${plan.file} changed since it was planned; it was left untouched.`
          });
          report.exitCode = 1;
        }
        break;
      }
    }
  }
  return report;
}
