import { test } from "node:test";
import * as assert from "node:assert/strict";
import type { AgentTerminalConnection } from "codetour-agent-management";
import { formatConnectionPlan } from "./connectionPlan";

/**
 * The one formatting of a connection plan the reader may hand to the user:
 * the terminal reader paints it as the picker's notice, the web reader sends
 * it as the conversation's connection notice, and both show the same sentence
 * for the same plan (ADR 0033, ADR 0044).
 *
 * The platform is a parameter so both spellings are pinned on any machine —
 * the command is what the user copies, so its quoting may not drift.
 */

function plan(overrides: Partial<AgentTerminalConnection> = {}): AgentTerminalConnection {
  return {
    kind: "terminal",
    methodId: "login",
    label: "Example",
    command: "example-login",
    args: [],
    env: {},
    ...overrides
  };
}

test("a plan without arguments is the command alone, with what it connects", () => {
  assert.equal(
    formatConnectionPlan(plan(), "linux"),
    "To connect Example, run: example-login"
  );
});

test("a plan's arguments follow its command in the order the agent declared", () => {
  assert.equal(
    formatConnectionPlan(plan({ args: ["--device", "--profile", "work"] }), "darwin"),
    "To connect Example, run: example-login --device --profile work"
  );
});

test("a plan's environment is exported in front of the command, unquoted when it needs no quoting", () => {
  assert.equal(
    formatConnectionPlan(
      plan({ args: ["--device"], env: { CODETOUR_TOKEN: "abc" } }),
      "linux"
    ),
    "To connect Example, run: env CODETOUR_TOKEN=abc example-login --device"
  );
});

test("a word the shell would split is single-quoted, and a quote inside it is escaped", () => {
  assert.equal(
    formatConnectionPlan(
      plan({ args: ["it's here"], env: { GREETING: "two words" } }),
      "linux"
    ),
    "To connect Example, run: env 'GREETING=two words' example-login 'it'\\''s here'"
  );
});

test("Windows runs the same plan in PowerShell, with the environment set first", () => {
  assert.equal(
    formatConnectionPlan(
      plan({ args: ["--device"], env: { CODETOUR_TOKEN: "abc" } }),
      "win32"
    ),
    "To connect Example, run in PowerShell: " +
      "[Environment]::SetEnvironmentVariable('CODETOUR_TOKEN', 'abc'); " +
      "& 'example-login' '--device'"
  );
});

test("Windows escapes a single quote by doubling it", () => {
  assert.equal(
    formatConnectionPlan(
      plan({ args: ["it's here"], env: { GREETING: "o'clock" } }),
      "win32"
    ),
    "To connect Example, run in PowerShell: " +
      "[Environment]::SetEnvironmentVariable('GREETING', 'o''clock'); " +
      "& 'example-login' 'it''s here'"
  );
});
