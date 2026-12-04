import { test } from "node:test";
import * as assert from "node:assert";
import * as nodeModule from "module";
import { createVscodeHost } from "../test/vscodeHost";
import { CodeTourStep } from "../store";

// The Tour Step Conversation context resolver, across the Changes Tour's
// Git-grounded targets and every step target kind: a question captures
// what the reader is shown — the Git snapshots of the analyzed commits and,
// for a diff, both displayed sides identified as such — never the current
// workspace file, the embedded contents, URI or directory targets are
// captured as displayed, and an unavailable target is reported as such.

const BASE_REF = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD_REF = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
// The checkout has moved past the analyzed commits: like playback, the
// captured context must reproduce the persisted comparison, not the
// moving tip's files.
const MOVED_REF = "cccccccccccccccccccccccccccccccccccccccc";

const BASE_PLAYER = ["const state = 0;", "const old = 1;", "const gone = 2;", ""].join("\n");
const HEAD_PLAYER = [
  "const state = 0;",
  "const fresh = 1;",
  "const anchor = 2;",
  "const more = 3;",
  ""
].join("\n");
const HEAD_ADDED = ["const added = 1;", "const second = 2;", ""].join("\n");
const HEAD_OTHER = ["const snapshot = 1;", "const kept = 2;"].join("\n");
const CURRENT_OTHER = ["const current = 9;", "const moved = 10;"].join("\n");
const CURRENT_STALE = ["const stale = 1;", "const live = 2;"].join("\n");

const host = createVscodeHost({
  configuration: {
    codetour: { showMarkers: false }
  },
  git: {
    branch: "main",
    head: MOVED_REF,
    commits: [BASE_REF, HEAD_REF],
    delayMs: 10,
    objects: {
      [`${BASE_REF}:/workspace/src/player.ts`]: { content: BASE_PLAYER },
      [`${HEAD_REF}:/workspace/src/player.ts`]: { content: HEAD_PLAYER },
      [`${HEAD_REF}:/workspace/src/added.ts`]: { content: HEAD_ADDED },
      [`${HEAD_REF}:/workspace/src/other.ts`]: { content: HEAD_OTHER }
    }
  },
  failMissingFiles: true
});

// The extension modules resolve a mocked `vscode` host, so they must be
// required after the load hook is in place.
const originalLoad = (nodeModule as unknown as { _load: unknown })._load as (
  request: string,
  ...args: unknown[]
) => unknown;
(nodeModule as unknown as { _load: unknown })._load = function (
  request: string,
  ...args: unknown[]
) {
  if (request === "vscode") {
    return host.vscode;
  }
  return originalLoad.apply(this, [request, ...args]);
};

const { registerPlayerModule } = require("../player");
const { store } = require("../store");
const { setStepChatResponder } = require("./stepChat");

interface RecordedContext {
  available: boolean;
  path?: string;
  code?: string;
  diagnostic?: string;
  description: string;
  comparison?: { baseFile: string; baseRef: string; file: string; ref: string };
  diff?: { text: string; baseFile: string; baseRef: string; file: string; ref: string };
}

const changesTour = {
  id: "file:///workspace/.tours/changes.tour",
  title: "1 - Changes Tour",
  description: "A changes tour",
  ref: HEAD_REF,
  baseRef: BASE_REF,
  steps: [
    {
      title: "Diff step",
      description: "L'étape explique la comparaison affichée.",
      file: "src/player.ts",
      display: "diff",
      line: 3
    },
    {
      title: "Added diff step",
      description: "L'étape explique le fichier ajouté.",
      file: "src/added.ts",
      display: "diff",
      line: 1
    },
    {
      title: "Snapshot step",
      description: "L'étape explique le snapshot affiché.",
      file: "src/other.ts",
      line: 2
    }
  ]
};

// A tour the reader followed before the Changes Tour: its current-file
// editor stays displayed next to every target the Changes Tour opens.
const browsingTour = {
  id: "file:///workspace/.tours/browsing.tour",
  title: "0 - Browsing",
  description: "A tour before the changes",
  steps: [
    {
      title: "Current file",
      description: "Le lecteur parcourt le fichier courant.",
      file: "src/other.ts",
      line: 1
    }
  ]
};

function changesStepTour(
  id: string,
  title: string,
  step: { title: string; description: string; file: string; display: "diff"; line: number }
) {
  return {
    id,
    title,
    description: "A changes tour",
    ref: HEAD_REF,
    baseRef: BASE_REF,
    steps: [step]
  };
}

function chatPanel() {
  return host.livePanels("codetour.tour")[0]!;
}

// Closing any live panel also clears the in-memory conversations, so every
// test starts from a clean chat state.
function resetChatState() {
  host.livePanels("codetour.tour").forEach(panel => panel.dispose());
}

function lastChatUpdate() {
  const messages = chatPanel().postedMessages.filter(
    message => (message as { type?: string }).type === "stepChat"
  );
  return messages[messages.length - 1] as {
    exchanges: { question: string; answerHtml: string; failed?: boolean }[];
    responding?: boolean;
    capturedProvenance?: string;
  };
}

async function startReading(tour: unknown) {
  await host.vscode.commands.executeCommand("codetourIA.startTour", tour);
  await host.vscode.commands.executeCommand("codetourIA.showStepDescription");
}

async function startTourWithSteps(fileName: string, steps: CodeTourStep[]) {
  await host.vscode.commands.executeCommand("codetourIA.startTour", {
    id: `file:///workspace/.tours/${fileName}`,
    title: "1 - Step Targets Tour",
    description: "A tour covering step target types",
    steps
  });
  await host.vscode.commands.executeCommand("codetourIA.showStepDescription");
  await host.waitFor(() =>
    host.panelHtml().includes("Ask a question about this step")
  );
}

async function ask(question: string) {
  chatPanel().receive({ type: "askQuestion", question });
  // The answer must complete before the test moves on: a new question is
  // blocked while the previous answer is still streaming.
  await host.waitFor(
    () =>
      lastChatUpdate().responding === false &&
      lastChatUpdate().exchanges.some(exchange => exchange.question === question)
  );
}

function recordContexts() {
  const received: { question: string; context: RecordedContext }[] = [];
  setStepChatResponder({
    answer: async (request: { question: string; context: RecordedContext }) => {
      received.push({ question: request.question, context: request.context });
      return "Réponse du répondant.";
    }
  });
  return received;
}

async function endTour() {
  await host.vscode.commands.executeCommand("codetourIA.endTour");
  await host.waitFor(() => store.activeTour === null);
}

test("a diff step sends the complete unified diff of the displayed comparison", async () => {
  registerPlayerModule(host.extensionContext);
  host.setFileContent("src/other.ts", CURRENT_OTHER);
  const received = recordContexts();

  await startReading(browsingTour);
  await host.waitFor(() => host.panelHtml().includes("Current file"));
  await endTour();

  await startReading(changesTour);
  await host.waitFor(() => host.panelHtml().includes("Diff step"));
  await ask("Que compare cette étape ?");

  // The comparison the reader displays: one unified diff of the base and
  // tour-ref snapshots, with the commits and paths it compares — never two
  // whole files, never the workspace's current content.
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].context, {
    available: true,
    path: "src/player.ts",
    diff: {
      text: [
        "diff --git a/src/player.ts b/src/player.ts",
        "--- a/src/player.ts",
        "+++ b/src/player.ts",
        "@@ -1,3 +1,4 @@",
        " const state = 0;",
        "-const old = 1;",
        "-const gone = 2;",
        "+const fresh = 1;",
        "+const anchor = 2;",
        "+const more = 3;"
      ].join("\n"),
      baseFile: "src/player.ts",
      baseRef: BASE_REF,
      file: "src/player.ts",
      ref: HEAD_REF
    },
    description: "L'étape explique la comparaison affichée."
  });
});

test("an added file diff has no original side and every line an addition", async () => {
  const received = recordContexts();

  await host.vscode.commands.executeCommand("codetourIA.nextTourStep");
  await host.waitFor(() => host.panelHtml().includes("Added diff step"));
  await ask("D'où vient ce fichier ?");

  assert.equal(received[0].context.available, true);
  assert.equal(received[0].context.diff?.text, [
    "diff --git a/src/added.ts b/src/added.ts",
    "--- /dev/null",
    "+++ b/src/added.ts",
    "@@ -0,0 +1,2 @@",
    "+const added = 1;",
    "+const second = 2;"
  ].join("\n"));
});

test("a snapshot step sends the displayed Git snapshot, not the current file", async () => {
  const received = recordContexts();

  await host.vscode.commands.executeCommand("codetourIA.nextTourStep");
  await host.waitFor(() => host.panelHtml().includes("Snapshot step"));
  await ask("Que montre ce snapshot ?");

  // The reader still has the current src/other.ts editor displayed from the
  // browsing tour; the captured code is the tour-ref snapshot, without any
  // silent substitution by that current file.
  assert.deepEqual(received[0].context, {
    available: true,
    path: "src/other.ts",
    // The snapshot is short: every line travels, numbered under its header.
    code: "src/other.ts:1-2 (total 2 lines)\n    1  const snapshot = 1;\n    2  const kept = 2;",
    description: "L'étape explique le snapshot affiché."
  });
});

test("an inaccessible commit is a comparison unavailable, never another file", async () => {
  const received = recordContexts();

  await endTour();
  await startReading({
    id: "file:///workspace/.tours/moved.tour",
    title: "2 - Moved",
    description: "A changes tour whose commits moved",
    ref: MOVED_REF,
    baseRef: BASE_REF,
    steps: [{
      title: "Moved diff",
      description: "L'explication survit au commit inaccessible.",
      file: "src/player.ts",
      display: "diff",
      line: 2
    }]
  });
  await host.waitFor(() =>
    host.messages.some(message => message.includes("comparison unavailable: src/player.ts"))
  );
  await host.waitFor(() => host.panelHtml().includes("Moved diff"));
  await ask("Et sans comparaison ?");

  // The comparison cannot be resolved: the reader is told so, the Step and
  // its conversation stay available, and no worktree content is sent.
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].context, {
    available: false,
    path: "src/player.ts",
    description: "L'explication survit au commit inaccessible.",
    diagnostic: `The comparison of src/player.ts between ${BASE_REF} and ${MOVED_REF} ` +
      `is unavailable: Unknown commit: ${MOVED_REF}`,
    comparison: {
      baseFile: "src/player.ts",
      baseRef: BASE_REF,
      file: "src/player.ts",
      ref: MOVED_REF
    }
  });
  assert.equal(received[0].context.code, undefined);
});

test("an unavailable diff target is reported as such, never substituted", async () => {
  const received = recordContexts();

  await endTour();
  await startReading(
    changesStepTour("file:///workspace/.tours/gone.tour", "2 - Gone", {
      title: "Gone diff",
      description: "L'explication survit au diff manquant.",
      file: "src/gone.ts",
      display: "diff",
      line: 2
    })
  );
  await host.waitFor(() =>
    host.messages.some(message => message.includes("comparison unavailable: src/gone.ts"))
  );
  await host.waitFor(() => host.panelHtml().includes("Gone diff"));
  await ask("Et sans comparaison ?");

  // The target cannot be displayed: the context says so, with the shared
  // diagnostic, instead of silently substituting another open file's code.
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].context, {
    available: false,
    path: "src/gone.ts",
    description: "L'explication survit au diff manquant.",
    diagnostic: `The comparison of src/gone.ts between ${BASE_REF} and ${HEAD_REF} ` +
      `is unavailable: neither src/gone.ts in ${BASE_REF} nor src/gone.ts in ` +
      `${HEAD_REF} is a file.`,
    comparison: {
      baseFile: "src/gone.ts", baseRef: BASE_REF, file: "src/gone.ts", ref: HEAD_REF
    }
  });
  assert.equal(received[0].context.code, undefined);
});

test("a comparison the commits do not hold is unavailable, never the current file", async () => {
  host.setFileContent("src/stale.ts", CURRENT_STALE);
  const received = recordContexts();

  await endTour();
  await startReading(
    changesStepTour("file:///workspace/.tours/stale.tour", "3 - Stale", {
      title: "Stale diff",
      description: "Le fichier courant ne remplace pas la comparaison.",
      file: "src/stale.ts",
      display: "diff",
      line: 1
    })
  );
  await host.waitFor(() => host.panelHtml().includes("Stale diff"));
  await ask("Que voit le lecteur ?");

  // The analyzed commits hold no such file: the reader displays no code and
  // sends none, instead of substituting the current file's content.
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].context, {
    available: false,
    path: "src/stale.ts",
    description: "Le fichier courant ne remplace pas la comparaison.",
    diagnostic: `The comparison of src/stale.ts between ${BASE_REF} and ${HEAD_REF} ` +
      `is unavailable: neither src/stale.ts in ${BASE_REF} nor src/stale.ts in ` +
      `${HEAD_REF} is a file.`,
    comparison: {
      baseFile: "src/stale.ts",
      baseRef: BASE_REF,
      file: "src/stale.ts",
      ref: HEAD_REF
    }
  });
  assert.equal(received[0].context.code, undefined);
});

test("an embedded-content step sends the code the reader actually sees", async () => {
  resetChatState();
  const received: RecordedContext[] = [];
  setStepChatResponder({
    answer: async (request: { question: string; context: RecordedContext }) => {
      received.push(request.context);
      return "Réponse embarquée.";
    }
  });

  registerPlayerModule(host.extensionContext);
  await startTourWithSteps("embedded.tour", [
    {
      title: "Embedded content",
      description: "Étape à contenu embarqué.",
      file: "player.ts",
      contents: 'const embedded = true;\nstartPlayer(embedded);\n',
      line: 1
    }
  ]);

  chatPanel().receive({
    type: "askQuestion",
    question: "Que fait ce contenu ?"
  });
  await host.waitFor(() => lastChatUpdate().responding === false);

  // The embedded contents are what the reader's step displays, so they are
  // what the responder receives, with the step's declared path.
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], {
    available: true,
    path: "player.ts",
    // The embedded text is sent whole, numbered: the same shared window as
    // every other target, with no truncation of its own.
    code: "player.ts:1-2 (total 2 lines)\n    1  const embedded = true;\n    2  startPlayer(embedded);",
    description: "Étape à contenu embarqué."
  });
  assert.match(lastChatUpdate().exchanges[0].answerHtml, /Réponse embarquée/);

  setStepChatResponder(undefined);
  chatPanel().dispose();
});

test("a directory-anchored step sends the declared directory, never a buffer", async () => {
  resetChatState();
  const received: RecordedContext[] = [];
  setStepChatResponder({
    answer: async (request: { question: string; context: RecordedContext }) => {
      received.push(request.context);
      return "Réponse répertoire.";
    }
  });

  registerPlayerModule(host.extensionContext);
  host.setFileContent("src/present.ts", ["const present = true;", "run();"].join("\n"));
  await startTourWithSteps("directory.tour", [
    {
      title: "File entry",
      description: "Étape avec fichier présent.",
      file: "src/present.ts",
      line: 1
    },
    {
      title: "Directory target",
      description: "Étape ancrée à un répertoire.",
      directory: "src"
    }
  ]);

  // The file step leaves its buffer open behind the reader; the directory
  // step presents no code, so the question must not capture that buffer.
  await host.vscode.commands.executeCommand("codetourIA.nextTourStep");
  await host.waitFor(() => host.panelHtml().includes("2 / 2"));
  chatPanel().receive({ type: "askQuestion", question: "Que trouve-t-on dans src ?" });
  await host.waitFor(() => lastChatUpdate().responding === false);

  assert.equal(received.length, 1);
  assert.deepEqual(received[0], {
    available: false,
    path: "src",
    description: "Étape ancrée à un répertoire."
  });
  assert.match(lastChatUpdate().exchanges[0].answerHtml, /Réponse répertoire/);

  setStepChatResponder(undefined);
  chatPanel().dispose();
});

test("a URI step sends the code displayed at its target", async () => {
  resetChatState();
  const received: RecordedContext[] = [];
  setStepChatResponder({
    answer: async (request: { question: string; context: RecordedContext }) => {
      received.push(request.context);
      return "Réponse URI.";
    }
  });

  registerPlayerModule(host.extensionContext);
  host.setFileContent("src/player.ts", ["const player = true;", "start();"].join("\n"));
  await startTourWithSteps("uri.tour", [
    {
      title: "URI target",
      description: "Étape ancrée à une URI.",
      uri: "file:///workspace/src/player.ts",
      line: 1
    }
  ]);

  chatPanel().receive({ type: "askQuestion", question: "Sur quoi pointe cette URI ?" });
  await host.waitFor(() => lastChatUpdate().responding === false);

  // The reader sees the URI's document, so the question carries that code,
  // not an unavailable target.
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], {
    available: true,
    path: "file:///workspace/src/player.ts",
    code: "file:///workspace/src/player.ts:1-2 (total 2 lines)\n    1  const player = true;\n    2  start();",
    description: "Étape ancrée à une URI."
  });
  assert.match(lastChatUpdate().exchanges[0].answerHtml, /Réponse URI/);

  setStepChatResponder(undefined);
  chatPanel().dispose();
});

test("an unavailable file target is reported as such, never substituted", async () => {
  resetChatState();
  const received: RecordedContext[] = [];
  setStepChatResponder({
    answer: async (request: { question: string; context: RecordedContext }) => {
      received.push(request.context);
      return "Réponse indisponible.";
    }
  });

  registerPlayerModule(host.extensionContext);
  host.setFileContent("src/present.ts", ["const present = true;", "run();"].join("\n"));
  await startTourWithSteps("unavailable.tour", [
    {
      title: "File entry",
      description: "Étape avec fichier présent.",
      file: "src/present.ts",
      line: 1
    },
    {
      title: "Missing file",
      description: "Étape au fichier disparu.",
      file: "src/gone.ts",
      line: 1
    }
  ]);

  // The reader is warned that the target is unavailable and the step stays
  // readable; the previous step's buffer is still open behind the panel.
  await host.vscode.commands.executeCommand("codetourIA.nextTourStep");
  await host.waitFor(() => host.panelHtml().includes("2 / 2"));
  await host.waitFor(() =>
    host.messages.some(message =>
      message.includes("file unavailable: src/gone.ts")
    )
  );
  chatPanel().receive({ type: "askQuestion", question: "Où est le code ?" });
  await host.waitFor(() => lastChatUpdate().responding === false);

  // The question reports the unavailable target as such, with its declared
  // path and the shared diagnostic; the still-open buffer of src/present.ts
  // is never substituted.
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], {
    available: false,
    path: "src/gone.ts",
    diagnostic: "file not found",
    description: "Étape au fichier disparu."
  });
  assert.match(lastChatUpdate().exchanges[0].answerHtml, /Réponse indisponible/);

  setStepChatResponder(undefined);
  // Ending the tour stops the player and its panel; a plain panel dispose
  // would re-render the missing target after the test ends.
  await host.vscode.commands.executeCommand("codetourIA.endTour");
});

test("a binary file without an anchor is neither opened nor sent", async () => {
  resetChatState();
  const received: RecordedContext[] = [];
  setStepChatResponder({
    answer: async (request: { question: string; context: RecordedContext }) => {
      received.push(request.context);
      return "Réponse binaire.";
    }
  });

  registerPlayerModule(host.extensionContext);
  host.setFileContent("src/pixel.bin", "PNG\u0000data");
  await startTourWithSteps("binary.tour", [
    {
      title: "Binary target",
      description: "Étape sur un fichier binaire.",
      file: "src/pixel.bin"
    }
  ]);

  chatPanel().receive({ type: "askQuestion", question: "Que contient ce fichier ?" });
  await host.waitFor(() => lastChatUpdate().responding === false);

  // The reader keeps the description and the conversation; the binary
  // content is neither displayed nor sent, and its diagnostic says why.
  assert.equal(received.length, 1);
  assert.ok(host.visibleTextEditors.every(editor => !editor.document.uri.path.endsWith("/pixel.bin")));
  assert.deepEqual(received[0], {
    available: false,
    path: "src/pixel.bin",
    diagnostic: "binary file not displayable",
    description: "Étape sur un fichier binaire."
  });
  assert.match(lastChatUpdate().exchanges[0].answerHtml, /Réponse binaire/);

  setStepChatResponder(undefined);
  await host.vscode.commands.executeCommand("codetourIA.endTour");
});

test("a buffer over the Git and transport limit is reported, never truncated", async () => {
  resetChatState();
  const received: RecordedContext[] = [];
  setStepChatResponder({
    answer: async (request: { question: string; context: RecordedContext }) => {
      received.push(request.context);
      return "Réponse volumineuse.";
    }
  });

  registerPlayerModule(host.extensionContext);
  host.setFileContent("src/bundle.js", "a".repeat(4 * 1024 * 1024 + 1));
  await startTourWithSteps("oversized.tour", [
    {
      title: "Oversized target",
      description: "Étape sur un fichier trop volumineux.",
      file: "src/bundle.js",
      line: 1
    }
  ]);

  chatPanel().receive({ type: "askQuestion", question: "Que contient ce fichier ?" });
  await host.waitFor(() => lastChatUpdate().responding === false);

  assert.equal(received.length, 1);
  assert.equal(received[0].available, false);
  assert.match(received[0].diagnostic ?? "", /context too large/);
  assert.equal(received[0].code, undefined);

  setStepChatResponder(undefined);
  await host.vscode.commands.executeCommand("codetourIA.endTour");
});

test("a view step sends only the description, without any code target", async () => {
  resetChatState();
  const received: RecordedContext[] = [];
  setStepChatResponder({
    answer: async (request: { question: string; context: RecordedContext }) => {
      received.push(request.context);
      return "Réponse vue.";
    }
  });

  registerPlayerModule(host.extensionContext);
  await startTourWithSteps("view.tour", [
    {
      title: "View target",
      description: "Étape focalisant une vue.",
      view: "explorer"
    }
  ]);

  chatPanel().receive({ type: "askQuestion", question: "Que montre cette vue ?" });
  await host.waitFor(() => lastChatUpdate().responding === false);

  // A view step presents no code at all: the question carries only the
  // step's explanation, without any invented target.
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], {
    available: false,
    description: "Étape focalisant une vue."
  });
  assert.match(lastChatUpdate().exchanges[0].answerHtml, /Réponse vue/);

  setStepChatResponder(undefined);
  chatPanel().dispose();
});

/** A source over the ceiling, one padded line each: the anchor is one line. */
function paddedSource(count: number): string {
  const padding = "x".repeat(1500);
  return Array.from(
    { length: count },
    (_, index) => `const line${index + 1} = ${index + 1}; ${padding}`
  ).join("\n");
}

test("an anchor inside a file over the ceiling receives its Context Window", async () => {
  resetChatState();
  const received: RecordedContext[] = [];
  setStepChatResponder({
    answer: async (request: { question: string; context: RecordedContext }) => {
      received.push(request.context);
      return "Réponse volumineuse.";
    }
  });

  registerPlayerModule(host.extensionContext);
  host.setFileContent("src/big.ts", paddedSource(3000));
  await startTourWithSteps("large.tour", [
    {
      title: "Large target",
      description: "Étape ancrée dans un fichier volumineux.",
      file: "src/big.ts",
      line: 1500
    }
  ]);

  chatPanel().receive({ type: "askQuestion", question: "Que fait cette ligne ?" });
  await host.waitFor(() => lastChatUpdate().responding === false);

  // The file is over the ceiling; the window the anchor produces is not, so
  // the question bears on the code instead of on no code at all (#388).
  assert.equal(received.length, 1);
  assert.equal(received[0].available, true);
  assert.equal(received[0].path, "src/big.ts");
  assert.equal(received[0].diagnostic, undefined);
  const rows = (received[0].code ?? "").split("\n");
  assert.equal(rows[0], "src/big.ts:1450-1549 (total 3000 lines)");
  assert.equal(rows.length, 101);
  assert.ok(rows[1].startsWith(" 1450  const line1450 = 1450;"), rows[1].slice(0, 40));

  setStepChatResponder(undefined);
  await host.vscode.commands.executeCommand("codetourIA.endTour");
});

test("a step whose document left the visible editors still sends its buffer", async () => {
  resetChatState();
  const received: RecordedContext[] = [];
  setStepChatResponder({
    answer: async (request: { question: string; context: RecordedContext }) => {
      received.push(request.context);
      return "Réponse hors écran.";
    }
  });

  registerPlayerModule(host.extensionContext);
  host.setFileContent("src/shown.ts", "const shown = 1;\nrun();\n");
  host.setFileContent("src/other.ts", "const other = 2;\nstop();\n");
  await startTourWithSteps("hidden.tour", [
    {
      title: "Shown target",
      description: "Étape dont l'éditeur sera remplacé.",
      file: "src/shown.ts",
      line: 1
    }
  ]);

  // The reader edits the displayed buffer, then opens another file in the
  // code column: the Step's document stays open, no editor shows it any more.
  const editor = host.editorFor("src/shown.ts")!;
  (editor.document as unknown as { replace: (text: string) => void })
    .replace("const shown = 1;\n// édité, non enregistré\nrun();");
  await host.vscode.window.showTextDocument(host.vscode.Uri.file("/workspace/src/other.ts"));
  host.hideEditorFor("src/shown.ts");
  assert.equal(host.editorFor("src/shown.ts"), undefined);

  chatPanel().receive({ type: "askQuestion", question: "Que fait la ligne éditée ?" });
  await host.waitFor(() => lastChatUpdate().responding === false);

  // The question still bears on the Step's own buffer — unsaved edit
  // included — instead of degrading to no code (#388, from #408).
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], {
    available: true,
    path: "src/shown.ts",
    code: "src/shown.ts:1-3 (total 3 lines)\n" +
      "    1  const shown = 1;\n" +
      "    2  // édité, non enregistré\n" +
      "    3  run();",
    description: "Étape dont l'éditeur sera remplacé."
  });
  // …and the Code Provenance stays the Step's, never "code unavailable".
  assert.match(lastChatUpdate().capturedProvenance ?? "", /^Context: Current code,/);
  assert.doesNotMatch(lastChatUpdate().capturedProvenance ?? "", /Code unavailable/);

  setStepChatResponder(undefined);
  await host.vscode.commands.executeCommand("codetourIA.endTour");
});

test("a step whose file is absent from the workspace is file not found, never another buffer", async () => {
  resetChatState();
  const received: RecordedContext[] = [];
  setStepChatResponder({
    answer: async (request: { question: string; context: RecordedContext }) => {
      received.push(request.context);
      return "Réponse absente.";
    }
  });

  registerPlayerModule(host.extensionContext);
  host.setFileContent("src/open.ts", "const open = 1;\nrun();\n");
  await startTourWithSteps("absent.tour", [
    {
      title: "Absent target",
      description: "Étape dont le fichier n'existe pas.",
      file: "src/absent.ts",
      line: 1
    }
  ]);
  // Another buffer stays open behind the reader, and no editor shows the
  // Step's file: nothing may stand in for the missing target.
  await host.vscode.window.showTextDocument(host.vscode.Uri.file("/workspace/src/open.ts"));

  chatPanel().receive({ type: "askQuestion", question: "Où est ce fichier ?" });
  await host.waitFor(() => lastChatUpdate().responding === false);

  assert.equal(received.length, 1);
  assert.deepEqual(received[0], {
    available: false,
    path: "src/absent.ts",
    diagnostic: "file not found",
    description: "Étape dont le fichier n'existe pas."
  });
  assert.doesNotMatch(lastChatUpdate().capturedProvenance ?? "", /Current code/);

  setStepChatResponder(undefined);
  await host.vscode.commands.executeCommand("codetourIA.endTour");
});
