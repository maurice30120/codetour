import * as childProcess from "node:child_process";

/**
 * The child processes started while `body` runs.
 *
 * Nothing above the façade can watch a process that starts and finishes inside
 * one request, so every way of starting one is wrapped for the duration of the
 * traversal and handed straight through: what is counted is what would really
 * have run, and the run itself is unchanged. Shared by the Host ACP test
 * files, so the wrapping is written once.
 */
export async function childProcessesStartedBy(body: () => Promise<void>): Promise<string[]> {
  const started: string[] = [];
  const module = childProcess as unknown as Record<string, (...args: unknown[]) => unknown>;
  const names = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"];
  const originals = new Map(names.map(name => [name, module[name]]));
  for (const name of names) {
    module[name] = (...args: unknown[]) => {
      started.push(name + " " + String(args[0]));
      const original = originals.get(name);
      if (!original) throw new Error("child_process." + name + " was not there to wrap");
      return original(...args);
    };
  }
  try {
    await body();
  } finally {
    for (const [name, original] of originals) {
      if (original) module[name] = original;
    }
  }
  return started;
}

/**
 * The starts that are not Git.
 *
 * Git is the one child process a block may reach: a Step that compares a change
 * reads its two commits to materialise the sides its Step Diff Link opens
 * (ticket #433). What a traversal must never reach is a conversation — an ACP
 * session, an agent process, a model — so the assertion names the process it
 * guards instead of trusting the count. Each start is recorded as the method
 * and its command, so the command is what this looks at.
 */
export function startedOtherThanGit(started: string[]): string[] {
  return started.filter(entry => !entry.endsWith(" git"));
}
