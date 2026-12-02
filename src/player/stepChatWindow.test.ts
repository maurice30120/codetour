import { test } from "node:test";
import * as assert from "node:assert";
import * as nodeModule from "module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createVscodeHost } from "../test/vscodeHost";

// The VS Code half of the Step Context Window (ADR 0043, ticket #385): the
// panel no longer sends the whole displayed document, but the shared
// hundred-line window computed on the buffer it displays — unsaved edits
// included — and the terminal's own context builder produces byte-identical
// code for the same step and the same source.

const host = createVscodeHost({
  configuration: {
    codetour: { showMarkers: false }
  }
});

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
const { resolveStepContext, setStepChatResponder } = require("./stepChat");
const { resolveReadonlyStepContext } = require("../cli/stepContext");
const { buildStepChatContext } = require("../cli/stepChatSupport");

interface RecordedContext {
  available: boolean;
  path?: string;
  code?: string;
  diagnostic?: string;
  description: string;
}

/** A source of `count` lines, each naming its own 1-based number. */
function source(count: number): string {
  return Array.from(
    { length: count },
    (_, index) => `const line${index + 1} = ${index + 1};`
  ).join("\n");
}

const tour = {
  id: "file:///workspace/.tours/window.tour",
  title: "1 - Window Tour",
  description: "A tour about the step context window",
  steps: [] as {
    title: string;
    description: string;
    file: string;
    line?: number;
    pattern?: string;
    selection?: { start: { line: number }; end: { line: number } };
  }[]
};

const workspaceRoot = host.vscode.Uri.file("/workspace");

/** A tour step displayed from the given buffer, and its captured context. */
async function capturedContext(
  step: (typeof tour.steps)[number],
  buffer: string
): Promise<RecordedContext> {
  tour.steps = [step];
  host.setFileContent(step.file, buffer);
  const document = await host.vscode.workspace.openTextDocument(
    host.vscode.Uri.joinPath(workspaceRoot, step.file)
  );
  await host.vscode.window.showTextDocument(document);
  const context = await resolveStepContext({
    tour,
    step: 0,
    thread: null,
    workspaceRoot
  });
  return context as RecordedContext;
}

test("the panel sends the shared window of the displayed buffer, not the whole document", async () => {
  const context = await capturedContext({
    title: "Middle of a long file",
    description: "Le lecteur voit le milieu du fichier.",
    file: "src/long.ts",
    line: 150
  }, source(300));

  assert.equal(context.path, "src/long.ts");
  const rows = (context.code ?? "").split("\n");
  assert.equal(rows[0], "src/long.ts:100-199 (total 300 lines)");
  assert.equal(rows[1], "  100  const line100 = 100;");
  assert.equal(rows[rows.length - 1], "  199  const line199 = 199;");
  assert.equal(rows.length, 101);
  // The first line of the document is no longer sent for a middle anchor.
  assert.doesNotMatch(context.code ?? "", /const line1 = 1;/);
  assert.equal(context.diagnostic, undefined);
});

test("the window is computed on the unsaved buffer, the reader's edits included", async () => {
  const edited = source(300).split("\n");
  // An edit the reader has not saved: only the buffer holds it.
  edited[149] = "const unsavedEdit = true;";
  const context = await capturedContext({
    title: "Unsaved edit",
    description: "Le lecteur a modifié le tampon sans sauver.",
    file: "src/edited.ts",
    line: 150
  }, edited.join("\n"));

  assert.match(context.code ?? "", /const unsavedEdit = true;/);
  assert.doesNotMatch(context.code ?? "", /const line150 = 150;/);
});

test("a degraded anchor sends the whole displayed file with its diagnostic", async () => {
  const context = await capturedContext({
    title: "Unmatched anchor",
    description: "L'ancre ne correspond à aucune ligne.",
    file: "src/short.ts",
    pattern: "nowhere"
  }, source(40));

  const rows = (context.code ?? "").split("\n");
  assert.equal(rows[0], "src/short.ts:1-40 (total 40 lines)");
  assert.equal(rows.length, 41);
  assert.equal(context.diagnostic, "The anchor was not found; the whole file is sent.");
});

test("the terminal and VS Code send byte-identical code for the same step and source", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "codetour-parity-"));
  try {
    mkdirSync(path.join(directory, "src"));
    writeFileSync(path.join(directory, "src", "long.ts"), source(300));
    const step = {
      title: "Parity",
      description: "La même étape, lue par les deux hôtes.",
      file: "src/long.ts",
      line: 150
    };
    const cliTour = { id: "t", title: "T", steps: [] };

    // Both hosts read the same displayed source: the terminal's file on
    // disk, VS Code's buffer above.
    const vscode = await capturedContext(step, source(300));
    const terminal = buildStepChatContext(
      cliTour,
      step,
      resolveReadonlyStepContext(directory, cliTour, step)
    ) as RecordedContext;

    assert.equal(terminal.code, vscode.code);
    assert.equal(terminal.diagnostic, vscode.diagnostic);
    assert.equal(terminal.path, vscode.path);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the conversation view shows the diagnostic the agent received", async () => {
  const received: RecordedContext[] = [];
  setStepChatResponder({
    answer: async (request: { context: RecordedContext }) => {
      received.push(request.context);
      return "Réponse du répondant.";
    }
  });
  registerPlayerModule(host.extensionContext);
  try {
    await host.vscode.commands.executeCommand("codetourIA.startTour", {
      ...tour,
      steps: [{
        title: "Unmatched anchor",
        description: "L'ancre ne correspond à aucune ligne.",
        file: "src/short.ts",
        pattern: "nowhere"
      }]
    });
    host.setFileContent("src/short.ts", source(40));
    await host.vscode.commands.executeCommand("codetourIA.showStepDescription");
    await host.waitFor(() => host.panelHtml().includes("Unmatched anchor"));
    const panel = host.livePanels("codetour.tour")[0]!;
    panel.receive({ type: "askQuestion", question: "Où est l'ancre ?" });
    await host.waitFor(() =>
      (panel.postedMessages as { type?: string; responding?: boolean }[])
        .some(message => message.type === "stepChat" && message.responding === false)
    );

    // The agent received the whole file, numbered, with the diagnostic...
    assert.equal(received.length, 1);
    assert.equal(received[0].diagnostic,
      "The anchor was not found; the whole file is sent.");
    // ...and the reader reads the same diagnostic next to its question.
    const chat = (panel.postedMessages as {
      type?: string;
      exchanges?: { contextDiagnostic?: string }[];
    }[]).filter(message => message.type === "stepChat").pop();
    assert.equal(chat?.exchanges?.[0].contextDiagnostic,
      "The anchor was not found; the whole file is sent.");
  } finally {
    setStepChatResponder(undefined);
    await host.vscode.commands.executeCommand("codetourIA.endTour");
  }
});
