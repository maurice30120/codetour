import { test } from "node:test";
import * as assert from "node:assert/strict";
import { classifyStepContextTarget } from "./stepContextTarget";
import { BINARY_NOT_DISPLAYABLE, FILE_NOT_FOUND, VSCODE_ONLY_NOTE } from "./stepContextTarget";
import { STEP_CONTEXT_MAX_BYTES } from "./stepContextWindow";
import {
  resolveStepContextOf, type DisplayedStepTarget, type StepContextVersion
} from "./stepContextResolution";

// The Step Context resolution, host by host and case by case (ADR 0043, #388).
// A reader resolves what it displays; this resolution decides what the agent
// receives and which version that context belongs to. Every case below is the
// same in VS Code, in the terminal and in the web reader: no substitution, no
// truncation, and the description and the conversation always available.

const BASE_REF = "a".repeat(40);
const HEAD_REF = "b".repeat(40);
const SNAPSHOT: StepContextVersion = { refs: { ref: HEAD_REF } };

/** The context of a target the shared classifier resolved from `text`. */
function targetOf(
  target: Parameters<typeof classifyStepContextTarget>[0],
  text?: string
): DisplayedStepTarget {
  return {
    kind: "target",
    classification: classifyStepContextTarget(
      target,
      text === undefined ? undefined : { read: () => text }
    )
  };
}

test("a displayed file sends the Context Window of the text the reader shows", () => {
  const step = { description: "Le fichier est expliqué.", file: "src/a.ts", line: 2 };
  const resolved = resolveStepContextOf(step, targetOf(step, "const a = 1;\nconst b = 2;\n"));

  assert.deepEqual(resolved.context, {
    available: true,
    path: "src/a.ts",
    code: "src/a.ts:1-2 (total 2 lines)\n    1  const a = 1;\n    2  const b = 2;",
    description: "Le fichier est expliqué."
  });
  assert.equal(resolved.provenance, "Current code");
  assert.equal(resolved.reference.source, "const a = 1;\nconst b = 2;\n");
});

test("a binary target is neither displayed nor sent, and says why", () => {
  const step = { description: "Le binaire est seulement mentionné.", file: "assets/logo.bin" };
  const resolved = resolveStepContextOf(step, targetOf(step, "PNG\u0000data"));

  assert.deepEqual(resolved.context, {
    available: false,
    path: "assets/logo.bin",
    diagnostic: BINARY_NOT_DISPLAYABLE,
    description: "Le binaire est seulement mentionné."
  });
  assert.equal(resolved.reference.source, undefined);
  // The reader shows no code at all, so the version it names is unavailable.
  assert.equal(resolved.provenance, "Code unavailable");
});

test("an absent file is file not found, never another version of the code", () => {
  const step = { description: "Le fichier a disparu.", file: "src/gone.ts", line: 1 };
  const resolved = resolveStepContextOf(step, targetOf(step));

  assert.deepEqual(resolved.context, {
    available: false,
    path: "src/gone.ts",
    diagnostic: FILE_NOT_FOUND,
    description: "Le fichier a disparu."
  });
  assert.equal(resolved.reference.source, undefined);
});

test("invalid UTF-8 carries the one replacement character in the sent window", () => {
  const step = { description: "Un octet isolé.", file: "src/latin1.ts", line: 2 };
  const decoded = new TextDecoder("utf-8", { fatal: false })
    .decode(new Uint8Array([0x61, 0x0a, 0xff, 0x0a, 0x62]));
  const resolved = resolveStepContextOf(step, targetOf(step, decoded));

  assert.ok(resolved.context.available);
  const code = resolved.context.available && "code" in resolved.context
    ? resolved.context.code
    : "";
  // Exactly one replacement character, and it is the one the reader displays.
  assert.equal(decoded.split("\uFFFD").length, 2);
  assert.equal(code.split("\uFFFD").length, 2);
  assert.match(code, /^ +2 {2}\uFFFD$/m);
});

test("a directory presents its path alone, with the Tour's own version", () => {
  const step = { description: "Le répertoire est la cible.", directory: "src" };
  const resolved = resolveStepContextOf(step, targetOf(step), SNAPSHOT);

  assert.deepEqual(resolved.context, {
    available: false,
    path: "src",
    description: "Le répertoire est la cible."
  });
  // No file of its own: the context names the frozen commit of the reading.
  assert.equal(resolved.provenance, `Snapshot ${HEAD_REF.slice(0, 7)}`);
  assert.equal(resolved.reference.snapshotRef, undefined);
});

test("a step without a target sends its description alone", () => {
  const step = { description: "Une étape d'orientation." };
  const resolved = resolveStepContextOf(step, { kind: "target", classification: { kind: "none" } });

  assert.deepEqual(resolved.context, {
    available: false,
    description: "Une étape d'orientation."
  });
  assert.equal(resolved.provenance, "Current code");
});

test("embedded content is a file, with its own provenance and the same anchors", () => {
  const contents = "const first = 1;\nconst second = 2;\nconst third = 3;";
  const step = {
    description: "L'extrait est embarqué.",
    file: "src/snippet.ts",
    contents,
    line: 2
  };
  const resolved = resolveStepContextOf(step, targetOf(step), { workspace: { localChanges: true } });

  assert.ok(resolved.context.available);
  assert.equal("code" in resolved.context ? resolved.context.path : "", "src/snippet.ts");
  // The annotation is anchored like a file: the third line is in the window.
  assert.match("code" in resolved.context ? resolved.context.code : "", /const third = 3;/);
  assert.equal(resolved.provenance, "Embedded content");
  // Embedded content has no file of its own to read from the workspace.
  assert.equal(resolved.reference.snapshotRef, undefined);
  assert.equal(resolved.reference.inaccessible, undefined);
});

test("an action only VS Code runs sends no code, and the note stays the reader's", () => {
  const step = { description: "Ouvre une page web.", uri: "https://example.com/doc" };
  const target = targetOf(step);
  assert.equal(target.kind === "target" ? target.classification.note : "", VSCODE_ONLY_NOTE);

  const resolved = resolveStepContextOf(step, target);
  assert.deepEqual(resolved.context, {
    available: false,
    path: "https://example.com/doc",
    description: "Ouvre une page web."
  });
  // The note belongs to the reader, never to what the agent is told.
  assert.equal("diagnostic" in resolved.context ? resolved.context.diagnostic : undefined, undefined);
});

test("a view and a set of commands are ignored, with no target of their own", () => {
  const view = { description: "Focalise l'explorateur.", view: "explorer" };
  assert.deepEqual(resolveStepContextOf(view, targetOf(view)).context, {
    available: false,
    description: "Focalise l'explorateur."
  });

  const commands = { description: "Démarre le lecteur.", commands: ["codetourIA.startTour"] };
  assert.deepEqual(resolveStepContextOf(commands, targetOf(commands)).context, {
    available: false,
    description: "Démarre le lecteur."
  });
});

test("a window over the ceiling is one diagnostic, never a truncated context", () => {
  const step = { description: "Le bundle est trop gros.", file: "dist/bundle.js", line: 1 };
  const resolved = resolveStepContextOf(
    step,
    targetOf(step, "a".repeat(STEP_CONTEXT_MAX_BYTES))
  );

  assert.equal(resolved.context.available, false);
  assert.equal("code" in resolved.context, false);
  assert.equal(resolved.context.path, "dist/bundle.js");
  assert.match(
    resolved.context.available ? "" : resolved.context.diagnostic ?? "",
    new RegExp(`^context too large: \\d+ bytes, the limit is ${STEP_CONTEXT_MAX_BYTES}$`)
  );
  // The reader displays no code, so no version is claimed for it.
  assert.equal(resolved.provenance, "Code unavailable");
});

test("a degraded anchor sends the context and reports what it could not place", () => {
  const step = { description: "L'ancre dépasse le fichier.", file: "src/short.ts", line: 900 };
  const resolved = resolveStepContextOf(step, targetOf(step, "const a = 1;\nconst b = 2;"));

  assert.ok(resolved.context.available);
  assert.match(
    "code" in resolved.context ? resolved.context.code : "",
    /src\/short\.ts:1-2 \(total 2 lines\)/
  );
  assert.equal(
    "diagnostic" in resolved.context ? resolved.context.diagnostic : "",
    "The anchor line 900 is beyond the file's 2 lines; line 2 is used."
  );
  assert.equal(resolved.provenance, "Current code");
});

test("a displayed comparison sends its complete diff and names its commits", () => {
  const comparison = {
    baseFile: "src/a.ts", baseRef: BASE_REF, file: "src/a.ts", ref: HEAD_REF
  };
  const resolved = resolveStepContextOf(
    { description: "La comparaison est expliquée." },
    {
      kind: "comparison",
      comparison,
      diff: "@@ -1 +1 @@\n-const a = 1;\n+const a = 2;",
      label: "src/a.ts"
    },
    { refs: { ref: HEAD_REF, baseRef: BASE_REF } }
  );

  assert.deepEqual(resolved.context, {
    available: true,
    path: "src/a.ts",
    diff: {
      text: "@@ -1 +1 @@\n-const a = 1;\n+const a = 2;",
      ...comparison
    },
    description: "La comparaison est expliquée."
  });
  assert.equal(resolved.provenance, `Comparison ${BASE_REF.slice(0, 7)} → ${HEAD_REF.slice(0, 7)}`);
  assert.equal(resolved.reference.snapshotRef, HEAD_REF);
});

test("an unavailable comparison keeps the description and names what is missing", () => {
  const comparison = {
    baseFile: "src/a.ts", baseRef: BASE_REF, file: "src/a.ts", ref: "c".repeat(40)
  };
  const resolved = resolveStepContextOf(
    { description: "La comparaison reste expliquée." },
    {
      kind: "comparison-unavailable",
      comparison,
      label: "src/a.ts",
      diagnostic: "The comparison of src/a.ts is unavailable: Unknown commit."
    },
    { refs: { unavailableRef: comparison.ref } }
  );

  assert.deepEqual(resolved.context, {
    available: false,
    path: "src/a.ts",
    description: "La comparaison reste expliquée.",
    diagnostic: "The comparison of src/a.ts is unavailable: Unknown commit.",
    comparison
  });
  assert.equal(resolved.provenance, `Code unavailable (${comparison.ref.slice(0, 7)} inaccessible)`);
  assert.equal(resolved.reference.inaccessible, comparison.ref);
});

test("a host diagnostic wins over the classification and carries no code", () => {
  const step = { description: "L'éditeur n'a pas pu ouvrir le fichier.", file: "src/a.ts" };
  const resolved = resolveStepContextOf(step, {
    kind: "target",
    classification: classifyStepContextTarget(step, { read: () => "const a = 1;" }),
    diagnostic: "file not found"
  });

  assert.deepEqual(resolved.context, {
    available: false,
    path: "src/a.ts",
    diagnostic: "file not found",
    description: "L'éditeur n'a pas pu ouvrir le fichier."
  });
  assert.equal(resolved.provenance, "Code unavailable");
});
