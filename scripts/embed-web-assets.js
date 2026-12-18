const fs = require("node:fs");
const path = require("node:path");

// Embeds the web reader's client assets into a generated TypeScript module so
// `codetour --renderer web` serves its page from the CLI bundle itself: no
// asset directory travels next to the packaged binary and nothing loads from
// a CDN. src/cli/web/page.ts imports the module and inlines the strings into
// the one served document.
//
// The files under src/cli/web/assets/ are the readable source of truth. After
// editing them, run `node scripts/embed-web-assets.js` and commit both copies;
// src/cli/web/page.test.ts fails when they diverge.

const root = path.resolve(__dirname, "..");
const sourceDir = path.join(root, "src", "cli", "web", "assets");
const target = path.join(root, "src", "cli", "web", "web-assets.generated.ts");

const files = fs.readdirSync(sourceDir, { withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => entry.name)
  .sort();

for (const required of ["app.css", "app.js"]) {
  if (!files.includes(required)) {
    throw new Error(`The web reader is missing ${required} in ${sourceDir}.`);
  }
}

const banner = [
  "// GENERATED FILE - do not edit by hand.",
  "// Regenerate with `node scripts/embed-web-assets.js` after editing",
  "// src/cli/web/assets/. The unit test page.test.ts fails when this module",
  "// diverges from those sources.",
  "",
].join("\n");

const entries = files.map(file => {
  const content = fs.readFileSync(path.join(sourceDir, file), "utf8");
  return `  ${JSON.stringify(file)}: ${JSON.stringify(content)}`;
});

fs.writeFileSync(
  target,
  `${banner}export const WEB_READER_ASSETS: Readonly<Record<string, string>> = {\n${entries.join(",\n")}\n};\n`
);
console.log(`Embedded ${files.length} web reader assets into ${path.relative(root, target)}`);
