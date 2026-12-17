import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  executeOpenStepDiffPlan,
  planOpenStepDiff,
  ZED_UNAVAILABLE_MESSAGE
} from "./openStepDiff";

/**
 * The Step Diff Link's opening decision (spec #428, ticket #433).
 *
 * What a click would have to do is one OS-level launch: the editor's own CLI,
 * with the two materialised sides and the Step's line on the arrival one. The
 * decision is pure — the scenarios below run in process and the launcher is a
 * recorded fake — so only the executor can ever touch a process.
 */

test("the plan launches the editor's CLI on the two sides, with the line on the arrival side", () => {
  const plan = planOpenStepDiff({
    zedAvailable: true,
    basePath: "/repo/.git/codetour/diff/1a2b3c4..5d6e7f8/base/src/example.ts",
    arrivalPath: "/repo/.git/codetour/diff/1a2b3c4..5d6e7f8/arrival/src/example.ts",
    line: 4
  });

  // `-e` because reuse is not this machine's default (measured: the CLI's own
  // default is `existing_window`, `~/.config/zed/settings.json` says
  // `new_window`, and only `-e` forces reuse); `--diff` because a Git reference
  // is not a path and only paths are accepted (measured: exit 1, "path does not
  // exist"); the position on the arrival argument because that is the side a
  // reader's Step anchors.
  assert.deepEqual(plan, {
    kind: "launch",
    invocations: [
      {
        command: "zed",
        args: [
          "-e",
          "--diff",
          "/repo/.git/codetour/diff/1a2b3c4..5d6e7f8/base/src/example.ts",
          "/repo/.git/codetour/diff/1a2b3c4..5d6e7f8/arrival/src/example.ts:4"
        ]
      }
    ]
  });
});

test("a Step with no line still opens the comparison, with no position", () => {
  const plan = planOpenStepDiff({
    zedAvailable: true,
    basePath: "/repo/.git/codetour/diff/1a2b3c4..5d6e7f8/base/a.ts",
    arrivalPath: "/repo/.git/codetour/diff/1a2b3c4..5d6e7f8/arrival/a.ts"
  });
  assert.equal(plan.kind, "launch");
  if (plan.kind !== "launch") return;
  assert.deepEqual(plan.invocations[0].args, [
    "-e",
    "--diff",
    "/repo/.git/codetour/diff/1a2b3c4..5d6e7f8/base/a.ts",
    "/repo/.git/codetour/diff/1a2b3c4..5d6e7f8/arrival/a.ts"
  ]);
});

test("a machine without the editor's CLI is a defined message, not a failed launch", () => {
  const plan = planOpenStepDiff({
    zedAvailable: false,
    basePath: "/repo/base.ts",
    arrivalPath: "/repo/arrival.ts",
    line: 2
  });
  assert.deepEqual(plan, { kind: "unavailable", message: ZED_UNAVAILABLE_MESSAGE });
  assert.match(ZED_UNAVAILABLE_MESSAGE, /zed/);
});

test("the executor runs the plan through its one injected launcher", async () => {
  const launched: string[] = [];
  await executeOpenStepDiffPlan(
    planOpenStepDiff({
      zedAvailable: true,
      basePath: "/repo/.git/codetour/diff/aa..bb/base/src/a.ts",
      arrivalPath: "/repo/.git/codetour/diff/aa..bb/arrival/src/a.ts",
      line: 7
    }),
    {
      spawn: async (command, args) => {
        launched.push(command + " " + args.join(" "));
      }
    }
  );
  assert.deepEqual(launched, [
    "zed -e --diff /repo/.git/codetour/diff/aa..bb/base/src/a.ts /repo/.git/codetour/diff/aa..bb/arrival/src/a.ts:7"
  ]);
});

test("an unavailable plan is refused with its own message, and launches nothing", async () => {
  const launched: string[] = [];
  await assert.rejects(
    executeOpenStepDiffPlan(
      { kind: "unavailable", message: ZED_UNAVAILABLE_MESSAGE },
      { spawn: async (command, args) => void launched.push(command + " " + args.join(" ")) }
    ),
    /Zed is not reachable/
  );
  assert.deepEqual(launched, [], "a comparison that cannot be opened launches nothing");
});

test("a launcher that is not there becomes the same defined message", async () => {
  await assert.rejects(
    executeOpenStepDiffPlan(
      planOpenStepDiff({ zedAvailable: true, basePath: "/repo/a.ts", arrivalPath: "/repo/b.ts" }),
      {
        spawn: async () => {
          const error = new Error("spawn zed ENOENT") as Error & { code?: string };
          error.code = "ENOENT";
          throw error;
        }
      }
    ),
    /Zed is not reachable/
  );
});
