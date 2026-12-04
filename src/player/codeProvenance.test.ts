import { test } from "node:test";
import * as assert from "node:assert";
import * as nodeModule from "module";
import { createVscodeHost } from "../test/vscodeHost";

// The Code Provenance of what the reader displays (#390): a Tour that
// declares a ref reads and labels the frozen snapshot, even when that SHA is
// the checkout's HEAD and the worktree has moved. The Tour title carries the
// provenance, the status bar repeats it, and the Step Conversation captures
// the same version for the agent's file view.

const BASE_REF = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD_REF = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MOVED_REF = "cccccccccccccccccccccccccccccccccccccccc";
const SHORT_HEAD = HEAD_REF.slice(0, 7);

const BASE_FILE = ["const base = 1;", ""].join("\n");
const SNAPSHOT_FILE = ["const snapshot = 1;", "const frozen = 2;", ""].join("\n");
const WORKTREE_FILE = ["const worktree = 9;", "const moved = 10;", ""].join("\n");
const SNAPSHOT_OTHER = ["const otherSnapshot = 1;", "const unchanged = 2;", ""].join("\n");
const WORKTREE_OTHER = ["const otherWorktree = 9;", ""].join("\n");

const host = createVscodeHost({
  configuration: {
    codetour: { showMarkers: false }
  },
  git: {
    branch: "main",
    // The checkout has moved past the analyzed comparison: only the frozen
    // refs can reproduce what the Tour displays.
    head: MOVED_REF,
    commits: [BASE_REF, HEAD_REF],
    objects: {
      [`${BASE_REF}:/workspace/src/frozen.ts`]: { content: BASE_FILE },
      [`${HEAD_REF}:/workspace/src/frozen.ts`]: { content: SNAPSHOT_FILE },
      [`${HEAD_REF}:/workspace/src/other.ts`]: { content: SNAPSHOT_OTHER }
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

const frozenTour = {
  id: "file:///workspace/.tours/frozen.tour",
  title: "1 - Frozen Tour",
  description: "A changes tour",
  ref: HEAD_REF,
  baseRef: BASE_REF,
  steps: [
    {
      title: "Frozen step",
      description: "Le snapshot est affiché.",
      file: "src/frozen.ts",
      line: 2
    }
  ]
};

const currentTour = {
  id: "file:///workspace/.tours/current.tour",
  title: "2 - Current Tour",
  description: "A project tour",
  steps: [
    {
      title: "Current step",
      description: "Le code courant est affiché.",
      file: "src/current.ts",
      line: 1
    }
  ]
};

function chatPanel() {
  return host.livePanels("codetour.tour")[0]!;
}

function lastChatUpdate() {
  const messages = chatPanel().postedMessages.filter(
    message => (message as { type?: string }).type === "stepChat"
  );
  return messages[messages.length - 1] as {
    exchanges: { question: string }[];
    responding?: boolean;
    capturedProvenance?: string;
  };
}

async function ask(question: string) {
  chatPanel().receive({ type: "askQuestion", question });
  await host.waitFor(
    () =>
      lastChatUpdate().responding === false &&
      lastChatUpdate().exchanges.some(exchange => exchange.question === question)
  );
}

async function startReading(tour: unknown) {
  host.setFileContent("src/frozen.ts", WORKTREE_FILE);
  host.setFileContent("src/other.ts", WORKTREE_OTHER);
  host.setFileContent("src/current.ts", "const current = true;\n");
  await host.vscode.commands.executeCommand("codetourIA.startTour", tour);
  await host.vscode.commands.executeCommand("codetourIA.showStepDescription");
}

test("a Changes Tour displays, labels and records its frozen snapshot", async () => {
  registerPlayerModule(host.extensionContext);
  const requests: {
    reference: { provenance: string; readFile(target: string): Promise<string> };
  }[] = [];
  setStepChatResponder({
    answer: async (request: never) => {
      requests.push(request);
      return "Réponse du snapshot.";
    }
  });

  await startReading(frozenTour);
  await host.waitFor(() => host.panelHtml().includes("Le snapshot est affiché."));

  // The reader, the title and the indicator all name the snapshot, and the
  // snapshot — not the moved worktree — is the document displayed.
  assert.match(
    host.panelHtml(),
    new RegExp(`<small>Frozen Tour · Snapshot ${SHORT_HEAD}</small>`)
  );
  const shown = host.visibleTextEditors.filter(
    editor =>
      editor.document.uri.scheme === "git" &&
      editor.document.uri.query.includes(HEAD_REF)
  );
  assert.equal(shown.length, 1);
  assert.equal(shown[0].document.getText(), SNAPSHOT_FILE);
  assert.ok(
    host.statusBarItems().some(item => item.text.includes(`Snapshot ${SHORT_HEAD}`)),
    "the status bar indicator repeats the provenance"
  );

  // The conversation captures the code version it was opened on: the same
  // snapshot for the displayed target, and the frozen commit for any other
  // workspace file the agent reads.
  await ask("Que montre-t-on ?");
  const reference = requests[0].reference;
  assert.equal(reference.provenance, `Snapshot ${SHORT_HEAD}`);
  assert.equal(await reference.readFile("/workspace/src/frozen.ts"), SNAPSHOT_FILE);
  assert.equal(await reference.readFile("/workspace/src/other.ts"), SNAPSHOT_OTHER);
  assert.match(
    lastChatUpdate().capturedProvenance ?? "",
    new RegExp(`^Context: Snapshot ${SHORT_HEAD}, captured at `)
  );

  await host.vscode.commands.executeCommand("codetourIA.endTour");
  setStepChatResponder(undefined);
});

test("a Step without code still names the Tour's frozen snapshot", async () => {
  registerPlayerModule(host.extensionContext);
  await startReading({
    id: "file:///workspace/.tours/folder.tour",
    title: "3 - Folder Tour",
    description: "A changes tour",
    ref: HEAD_REF,
    baseRef: BASE_REF,
    steps: [
      { title: "Folder step", description: "Le dossier est affiché.", directory: "src" }
    ]
  });
  await host.waitFor(() => host.panelHtml().includes("Le dossier est affiché."));

  // The Step shows no code, but the Tour it belongs to still reads the
  // frozen snapshot: the title never claims the worktree.
  assert.match(
    host.panelHtml(),
    new RegExp(`<small>Folder Tour · Snapshot ${SHORT_HEAD}</small>`)
  );
  assert.equal(store.activeTour.codeProvenance, `Snapshot ${SHORT_HEAD}`);
  await host.vscode.commands.executeCommand("codetourIA.endTour");
});

test("a Tour with no declared ref reads and labels the current code", async () => {
  registerPlayerModule(host.extensionContext);
  const requests: { reference: { provenance: string } }[] = [];
  setStepChatResponder({
    answer: async (request: never) => {
      requests.push(request);
      return "Réponse courante.";
    }
  });

  await startReading(currentTour);
  await host.waitFor(() => host.panelHtml().includes("Le code courant est affiché."));

  assert.match(host.panelHtml(), /<small>Current Tour · Current code<\/small>/);
  assert.ok(
    host.statusBarItems().some(item => item.text.includes("Current code")),
    "the status bar indicator names the current code"
  );
  assert.equal(store.activeTour.codeProvenance, "Current code");

  await ask("Que lit-on ?");
  assert.equal(requests[0].reference.provenance, "Current code");
  assert.match(
    lastChatUpdate().capturedProvenance ?? "",
    /^Context: Current code, captured at /
  );

  await host.vscode.commands.executeCommand("codetourIA.endTour");
  setStepChatResponder(undefined);
});

test("two Tours of one modified workspace share its label, whatever they say", async () => {
  registerPlayerModule(host.extensionContext);
  const requests: { reference: { provenance: string } }[] = [];
  setStepChatResponder({
    answer: async (request: never) => {
      requests.push(request);
      return "Réponse locale.";
    }
  });

  // One Tour Workspace, two Tours: the sentence the Tour Generator appends when
  // it includes uncommitted changes, and the same Tour edited or translated by
  // hand afterwards. The worktree carries uncommitted changes, and that — not
  // the wording — is the version the reader displays (ticket #407).
  host.setGitChanges({ workingTreeChanges: ["/workspace/src/current.ts"] });
  try {
    const generated = {
      ...currentTour,
      id: "file:///workspace/.tours/generated.tour",
      title: "4 - Generated Tour",
      description:
        "Generated from the merge-base of `main` (`aaaaaaaa`) to `main` (`bbbbbbbb`), " +
        "including uncommitted changes (non-reproducible local state)."
    };
    const edited = {
      ...currentTour,
      id: "file:///workspace/.tours/edited.tour",
      title: "5 - Edited Tour",
      description: "Généré, modifications locales non reproductibles."
    };

    await startReading(generated);
    await host.waitFor(() => host.panelHtml().includes("Le code courant est affiché."));
    assert.match(host.panelHtml(), /<small>Generated Tour · Local changes<\/small>/);
    assert.equal(store.activeTour.codeProvenance, "Local changes");
    await ask("Que lit-on ?");
    assert.equal(requests[0].reference.provenance, "Local changes");
    assert.match(
      lastChatUpdate().capturedProvenance ?? "",
      /^Context: Local changes, captured at /
    );
    await host.vscode.commands.executeCommand("codetourIA.endTour");

    // The same workspace, a Tour whose description lost the sentence: the
    // label is unchanged, so a hand-edited or translated description can no
    // longer claim to read the current code.
    await startReading(edited);
    await host.waitFor(() => host.panelHtml().includes("Le code courant est affiché."));
    assert.match(host.panelHtml(), /<small>Edited Tour · Local changes<\/small>/);
    assert.equal(store.activeTour.codeProvenance, "Local changes");
    await host.vscode.commands.executeCommand("codetourIA.endTour");
  } finally {
    host.setGitChanges({});
    setStepChatResponder(undefined);
  }
});

test("a clean worktree reads the current code, whatever the Tour says", async () => {
  registerPlayerModule(host.extensionContext);
  // The generator's sentence stays displayed on a clean worktree: the reader
  // names the version Git confirms, never the prose it was told.
  const stale = {
    ...currentTour,
    id: "file:///workspace/.tours/stale.tour",
    title: "6 - Stale Tour",
    description:
      "Generated from the merge-base of `main` (`aaaaaaaa`) to `main` (`bbbbbbbb`), " +
      "including uncommitted changes (non-reproducible local state)."
  };
  await startReading(stale);
  await host.waitFor(() => host.panelHtml().includes("Le code courant est affiché."));
  assert.match(host.panelHtml(), /<small>Stale Tour · Current code<\/small>/);
  assert.equal(store.activeTour.codeProvenance, "Current code");
  await host.vscode.commands.executeCommand("codetourIA.endTour");
});

test("a change under .tours is a CodeTour artifact, not a change to the code", async () => {
  registerPlayerModule(host.extensionContext);
  // The worktree's only edit is a hand-edited Tour. That is CodeTour's own
  // artifact, not the user's code, so the reader still displays the current
  // code — the rule `git status` applies for the terminal and the web readers
  // is the one the Git extension's cached changes obey here (ticket #407).
  host.setGitChanges({ workingTreeChanges: ["/workspace/.tours/current.tour"] });
  try {
    await startReading(currentTour);
    await host.waitFor(() => host.panelHtml().includes("<small>Current Tour"));
    assert.match(host.panelHtml(), /<small>Current Tour · Current code<\/small>/);
    assert.equal(store.activeTour.codeProvenance, "Current code");
    await host.vscode.commands.executeCommand("codetourIA.endTour");

    // The other side of the rule: one file of the user's code changed as well,
    // and the workspace is again the local state Git cannot reproduce. The
    // Tour's own file is still edited, and decides nothing.
    host.setGitChanges({
      workingTreeChanges: ["/workspace/.tours/current.tour", "/workspace/src/current.ts"]
    });
    await startReading({
      ...currentTour,
      id: "file:///workspace/.tours/artifact.tour",
      title: "8 - Artifact Tour"
    });
    await host.waitFor(() => host.panelHtml().includes("<small>Artifact Tour"));
    assert.match(host.panelHtml(), /<small>Artifact Tour · Local changes<\/small>/);
    assert.equal(store.activeTour.codeProvenance, "Local changes");
    await host.vscode.commands.executeCommand("codetourIA.endTour");
  } finally {
    host.setGitChanges({});
  }
});
