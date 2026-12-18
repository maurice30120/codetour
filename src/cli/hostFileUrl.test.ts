import { test } from "node:test";
import * as assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hostFileUrl } from "./hostFileUrl";
import { localHostPathStyle, parseHostFileUrl } from "../test/hostFileUrl";

/**
 * The one conversion from an absolute path to the Host file URL a click opens
 * (spec #446, ticket #448).
 *
 * The expected targets below are literals, written from the Host's measured
 * parsing (see `src/test/hostFileUrl.ts`): the listener strips `zed://file`,
 * percent-decodes the remainder, and drops one leading `/` before an absolute
 * Windows path. Each shape is pinned on every CI platform — the conversion is
 * shape-detected, not host-detected, so a Windows drive letter is verified on
 * Ubuntu and a POSIX path on Windows — and the round trip through the
 * simulated listener answers the path the Host would open.
 */

test("a POSIX absolute path keeps its shape, separators included", () => {
  assert.equal(
    hostFileUrl("/repo/.git/codetour/diff/aa..bb/arrival/src/example.ts"),
    "zed://file/repo/.git/codetour/diff/aa..bb/arrival/src/example.ts"
  );
});

test("spaces are percent-encoded, never left raw in the link target", () => {
  assert.equal(
    hostFileUrl("/Users/foo/My Documents/a b.ts"),
    "zed://file/Users/foo/My%20Documents/a%20b.ts"
  );
});

test("Unicode is percent-encoded as its UTF-8 bytes", () => {
  assert.equal(
    hostFileUrl("/tmp/café/naïve.ts"),
    "zed://file/tmp/caf%C3%A9/na%C3%AFve.ts"
  );
});

test("URL-reserved characters are escaped so the target survives a Markdown link", () => {
  assert.equal(
    hostFileUrl("/tmp/a#b?c%d&e=f.ts"),
    "zed://file/tmp/a%23b%3Fc%25d%26e%3Df.ts"
  );
  assert.equal(
    hostFileUrl("/tmp/a(b)+c.ts"),
    "zed://file/tmp/a%28b%29%2Bc.ts"
  );
});

test("a backslash inside a POSIX file name is a character, not a separator", () => {
  assert.equal(hostFileUrl("/tmp/a\\b.ts"), "zed://file/tmp/a%5Cb.ts");
});

test("a colon inside a POSIX file name stays readable", () => {
  assert.equal(hostFileUrl("/tmp/a:b.ts"), "zed://file/tmp/a:b.ts");
});

test("a Windows drive letter becomes a URL path with a leading slash", () => {
  assert.equal(
    hostFileUrl("C:\\repo\\.git\\codetour\\diff\\aa..bb\\arrival\\src\\example.ts"),
    "zed://file/C:/repo/.git/codetour/diff/aa..bb/arrival/src/example.ts"
  );
  assert.equal(
    hostFileUrl("C:\\Users\\foo\\My Documents\\a b.ts"),
    "zed://file/C:/Users/foo/My%20Documents/a%20b.ts"
  );
  assert.equal(
    hostFileUrl("C:\\Users\\José\\café.ts"),
    "zed://file/C:/Users/Jos%C3%A9/caf%C3%A9.ts"
  );
});

test("mixed Windows separators all become URL separators", () => {
  assert.equal(hostFileUrl("C:/Users/foo\\bar.ts"), "zed://file/C:/Users/foo/bar.ts");
});

test("a UNC path keeps its double leading slash for the Host to reopen", () => {
  assert.equal(
    hostFileUrl("\\\\server\\share\\repo\\a.ts"),
    "zed://file//server/share/repo/a.ts"
  );
  assert.equal(
    hostFileUrl("\\\\server\\share dir\\a b.ts"),
    "zed://file//server/share%20dir/a%20b.ts"
  );
});

test("a Windows rooted path without a drive letter keeps its single leading slash", () => {
  assert.equal(hostFileUrl("\\Users\\foo\\a.ts"), "zed://file/Users/foo/a.ts");
});

test("no prefix is ever concatenated with a native path", () => {
  // The regression this ticket fixes: `zed://file` + `C:\...` produced
  // `zed://fileC:\...`, which no listener can open.
  for (const native of [
    "C:\\repo\\a.ts",
    "C:/repo/a.ts",
    "\\\\server\\share\\a.ts",
    "\\Users\\foo\\a.ts"
  ]) {
    const target = hostFileUrl(native);
    assert.ok(target.startsWith("zed://file/"), `Expected a slash after the prefix in: ${target}`);
    assert.ok(!target.includes("\\"), `Expected no native separator in: ${target}`);
    assert.ok(!/zed:\/\/file[A-Za-z]:/.test(target), `Expected no drive letter glued to the prefix in: ${target}`);
  }
});

test("the Host reopens the announced POSIX path", () => {
  for (const absolute of [
    "/repo/.git/codetour/diff/aa..bb/arrival/src/example.ts",
    "/Users/foo/My Documents/a b.ts",
    "/tmp/café/naïve.ts",
    "/tmp/a#b?c%d&e=f.ts",
    "/tmp/a(b)+c.ts",
    "/tmp/a\\b.ts",
    "/tmp/a:b.ts"
  ]) {
    assert.equal(parseHostFileUrl(hostFileUrl(absolute), "posix"), absolute);
  }
});

test("the Host reopens the announced Windows path under Windows semantics", () => {
  // The listener answers forward-slash forms; the comparison is against the
  // input with its separators normalised, which is the same path.
  assert.equal(
    parseHostFileUrl(hostFileUrl("C:\\Users\\foo\\a b.ts"), "windows"),
    "C:/Users/foo/a b.ts"
  );
  assert.equal(
    parseHostFileUrl(hostFileUrl("\\\\server\\share\\a.ts"), "windows"),
    "//server/share/a.ts"
  );
  assert.equal(
    parseHostFileUrl(hostFileUrl("\\Users\\foo\\a.ts"), "windows"),
    "/Users/foo/a.ts"
  );
  // A POSIX-shaped path is left untouched by the Windows rule: only a leading
  // slash before an absolute Windows path is dropped.
  assert.equal(
    parseHostFileUrl(hostFileUrl("/Users/foo/a.ts"), "windows"),
    "/Users/foo/a.ts"
  );
});

test("a path that is not absolute is refused", () => {
  for (const relative of ["relative/path.ts", "src/example.ts", "", "C:relative.ts"]) {
    assert.throws(() => hostFileUrl(relative), /absolute/, `Expected a refusal for: ${relative}`);
  }
});

test("a real file with spaces, Unicode and reserved characters is reopened by its link", () => {
  // The external behaviour on the machine the test runs on: the target the
  // block prints decodes, under the local Host's semantics, to the very file,
  // canonically compared so short names and case cannot fake a mismatch.
  const directory = mkdtempSync(path.join(os.tmpdir(), "codetour host url café-"));
  try {
    const file = path.join(directory, "a b#ç.ts");
    writeFileSync(file, "const alpha = 1;\n");
    const target = hostFileUrl(file);
    assert.ok(!target.includes(" "), `Expected no raw space in: ${target}`);
    const opened = parseHostFileUrl(target, localHostPathStyle());
    assert.equal(realpathSync.native(opened), realpathSync.native(file));
    assert.equal(readFileSync(opened, "utf8"), "const alpha = 1;\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
