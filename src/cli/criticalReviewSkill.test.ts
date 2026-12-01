import { test } from "node:test";
import * as assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "path";
import { COPILOT_PLUGIN_FILES } from "./copilot-plugin.generated";
import { PI_PLUGIN_FILES } from "./pi-plugin.generated";

// The critical-review method is what makes `reviewMode: "critical"` a method and
// not a word (spec #320, DESIGN §12). Both shipped skills carry it beside their
// SKILL.md, because no server serves it any more, and CodeTour owns its text:
// no upstream copy and no license file travel with it (ADR 0041).

const repository = path.resolve(__dirname, "../../..");
const sourceDirectory = path.join(repository, "packages", "copilot-plugin", "critical-review");
const skills = [
  {
    name: "Copilot",
    directory: path.join(repository, "packages", "copilot-plugin", "skills", "codetour-generate"),
    files: COPILOT_PLUGIN_FILES
  },
  {
    name: "Pi",
    directory: path.join(repository, "packages", "pi-plugin", "skills", "codetour-generate"),
    files: PI_PLUGIN_FILES
  }
];

const method = "critical-review.md";

for (const skill of skills) {
  test(`the ${skill.name} skill ships a byte-identical critical-review method`, () => {
    const source = readFileSync(path.join(sourceDirectory, method), "utf8");
    const copy = path.join(skill.directory, "references", method);
    assert.ok(existsSync(copy), `${method} beside the skill`);
    assert.equal(
      readFileSync(copy, "utf8"),
      source,
      `${method} diverges from packages/copilot-plugin/critical-review; run node scripts/embed-review-skill.js`
    );
  });

  test(`the ${skill.name} critical module requires reading the method`, () => {
    const content = readFileSync(path.join(skill.directory, "references", "changes-tour-critical.md"), "utf8");
    // The module lives in `references/` itself: it names its sibling bare, and
    // the skill it defers to is one directory up.
    assert.match(content, /`critical-review\.md`/);
    assert.doesNotMatch(content, /references\/references\//);
    assert.match(content, /before exploring/i);
    // The critical path keeps the two axes, the method and the attribution.
    assert.match(content, /\*\*Standards:\*\*/);
    assert.match(content, /\*\*Spec:\*\*/);
    assert.match(content, /Matt Pocock/);
    assert.match(content, /MIT/);
  });

  test(`the ${skill.name} shipped references vendor no upstream text`, () => {
    // CodeTour owns the method: a returned `upstream-*` file would be a
    // vendored copy nobody maintains, and the licence no longer travels.
    const shipped = readdirSync(path.join(skill.directory, "references"));
    assert.deepEqual(
      shipped.filter(name => name.startsWith("upstream-")),
      []
    );
  });

  test(`the ${skill.name} project and neutral modules never load the critical method`, () => {
    // A Project Tour and a neutral Changes Tour are complete without the review
    // method: naming it there would load what the mode does not use.
    for (const name of ["project-tour.md", "changes-tour-neutral.md"]) {
      const content = readFileSync(path.join(skill.directory, "references", name), "utf8");
      for (const resource of [method, "changes-tour-critical.md"]) {
        assert.doesNotMatch(content, new RegExp(resource.replace(/\./g, "\\.")), `${name} must not name ${resource}`);
      }
    }
  });

  test(`the ${skill.name} skill forbids opening the method on the other paths`, () => {
    // The routing loads exactly one module, so the isolation of the method is a
    // rule addressed to the agent, not a prediction about the path.
    const content = readFileSync(path.join(skill.directory, "SKILL.md"), "utf8");
    assert.match(content, /On\s+a Project Tour or a neutral Changes Tour, do not open that method/);
  });

  test(`the ${skill.name} plugin embeds the method, so it installs offline`, () => {
    const embedded = skill.files[`skills/codetour-generate/references/${method}`];
    assert.ok(embedded, `${method} is embedded in the generated plugin mirror`);
    assert.equal(embedded, readFileSync(path.join(sourceDirectory, method), "utf8"));
  });
}

test("the method carries the two axes and the attribution", () => {
  const content = readFileSync(path.join(sourceDirectory, method), "utf8");
  assert.match(content, /\*\*Standards:\*\*/);
  assert.match(content, /\*\*Spec:\*\*/);
  assert.match(content, /Matt Pocock/);
  // The attribution says where the method comes from and that the text is ours.
  assert.match(content, /MIT/);
  assert.match(content, /inspired by/i);
});

test("the method stays one readable file", () => {
  // The whole point of owning the text: one file the agent reads, instead of a
  // pack of three whose licence was read for no method. The budget is advisory
  // in the same way as the step limit: a second file needs a decision, not an
  // edit.
  const entries = readdirSync(sourceDirectory);
  assert.deepEqual(entries, [method]);
});
