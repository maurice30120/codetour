import { test } from "node:test";
import * as assert from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";

/**
 * The guard of the package boundary: `codetour-agent-management` carries the
 * generic ACP stack that VS Code, the terminal reader and the local web
 * reader share, so it may not reach back into a host. `vscode` is the host
 * binding, an HTTP client would let a module talk to a provider itself, and
 * the CodeTour store types (`CodeTour`, `CodeTourStep`) pull `vscode` in
 * transitively — the package defines its own step context instead.
 */

/** Compiled tests live in dist/test; the sources sit in the package's src/. */
const SOURCES = path.join(__dirname, "..", "..", "src");

/** The modules the package ships: the scan below never passes on an empty set. */
const SHIPPED_SOURCES = [
  "acpAgentProcess.ts",
  "acpModelOptions.ts",
  "acpSession.ts",
  "agentAuth.ts",
  "agentCatalogue.ts",
  "agentController.ts",
  "agentProbe.ts",
  "comparisonIdentity.ts",
  "fakeAcpAgent.ts",
  "fallbackStepChatAgent.ts",
  "index.ts",
  "mcpServerGuard.ts",
  "messageOf.ts",
  "piReadonlyLauncher.ts",
  "stepChatAgent.ts",
  "stepChatContract.ts",
  "vibeAcpEntry.ts"
];

const FORBIDDEN_SPECIFIERS = [
  /^vscode$/,
  /^(node:)?https?$/,
  /^(axios|got|node-fetch|undici)$/
];

const TOUR_MODEL_TYPE = /\b(CodeTour|CodeTourStep)\b/;

interface ImportClause {
  clause: string;
  specifier: string;
}

function sourceFiles(): string[] {
  return readdirSync(SOURCES)
    .filter(name => name.endsWith(".ts"))
    .sort();
}

function readSource(file: string): string {
  return readFileSync(path.join(SOURCES, file), "utf8");
}

/** Every static import (`import ... from "x"`), with its imported clause. */
function staticImports(source: string): ImportClause[] {
  const imports: ImportClause[] = [];
  const pattern = /import\s+(?:type\s+)?([^;]*?)\s*from\s+"([^"]+)";/g;
  for (const match of source.matchAll(pattern)) {
    imports.push({ clause: match[1], specifier: match[2] });
  }
  return imports;
}

/** The specifiers of every static, `require` and dynamic import. */
function importedSpecifiers(source: string): string[] {
  const specifiers = staticImports(source).map(entry => entry.specifier);
  const calls = /(?:require|import)\(\s*"([^"]+)"\s*\)/g;
  for (const match of source.matchAll(calls)) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

test("the package ships the generic ACP modules and nothing else", () => {
  assert.deepEqual(sourceFiles(), SHIPPED_SOURCES);
});

test("no module imports vscode or an HTTP client", () => {
  const offenders = sourceFiles().flatMap(file =>
    importedSpecifiers(readSource(file))
      .filter(specifier => FORBIDDEN_SPECIFIERS.some(pattern => pattern.test(specifier)))
      .map(specifier => `${file} imports ${specifier}`)
  );
  assert.deepEqual(offenders, [], "the package must stay host- and transport-free");
});

test("no module imports a CodeTour Tour or TourStep type", () => {
  const offenders = sourceFiles().flatMap(file =>
    staticImports(readSource(file)).flatMap(({ clause, specifier }) => {
      const reasons: string[] = [];
      if (TOUR_MODEL_TYPE.test(clause)) {
        reasons.push(`${file} imports the Tour model type in "${clause.trim()}"`);
      }
      // The store lives outside the package: any parent-directory import
      // reaches into a host or into CodeTour's model.
      if (specifier.startsWith("..")) {
        reasons.push(`${file} imports ${specifier} from outside the package`);
      }
      return reasons;
    })
  );
  assert.deepEqual(offenders, [], "the package must stay free of the Tour model");
});
