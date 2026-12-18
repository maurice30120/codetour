/**
 * The code links of a Step description, resolved for the ACP Playback Surface
 * (spec #446, ticket #451; ADR 0045 as amended for this surface).
 *
 * The shared renderer leaves links as the author wrote them (ADR 0045): a
 * workspace-relative destination means nothing to a Host, which resolves a
 * link against nothing. Before the description is emitted into the Host's
 * panel, this module rewrites the inline links whose destination names a file
 * of the workspace to that file's Host file URL — the one conversion of
 * `src/cli/hostFileUrl.ts`, the same one the Step Diff Link targets are built
 * with (ticket #448) — so a click opens the file the author pointed at.
 *
 * What is rewritten, and what is left exactly as written:
 *
 * - A destination with a URI scheme (`https:`, `data:`, `zed:`, …) is
 *   external; a pure anchor (`#section`) and an absolute path name no
 *   workspace file. All three pass through untouched, and so does an image
 *   (`![alt](…)`), which the renderer has already inlined into a `data:` URI.
 * - A `#L12` fragment is a line position, and it travels in the Host
 *   contract's own form: the `:line` suffix `PathWithPosition::parse_str`
 *   parses out of every path the Host opens (Zed `crates/util/src/paths.rs`,
 *   measured — `test_file.rs:1` opens at row 1). Any other fragment — a
 *   section anchor, a line range — stays as written rather than dropping an
 *   anchor or claiming a position the contract cannot express.
 * - A destination is resolved only when it names an existing file inside the
 *   workspace. A missing target, or one that escapes the workspace, is left
 *   exactly as the author wrote it: no target is ever replaced by another
 *   file, and nothing claims a file that is not there (ADR 0043).
 * - Nothing inside a fenced code block is touched, so a Mermaid source fence
 *   reaches the Host intact.
 *
 * Only inline links are read — the same construct the shared renderer reads
 * for local images — and resolution follows the platform's path semantics, as
 * every other reader's does. Reference-style links, autolinks and inline code
 * spans are left alone.
 */
import * as fs from "fs";
import * as path from "path";
import { hostFileUrl } from "../hostFileUrl";

/** A URI scheme, recognised the way the shared renderer recognises one. */
const URI_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/** A line position fragment (`#L12`); any other fragment is an anchor. */
const LINE_POSITION_FRAGMENT = /^#L([1-9]\d*)$/;

/**
 * An inline Markdown link or image: the optional image marker, the text, and
 * the parenthesised inner — the destination plus an optional title.
 */
const INLINE_LINK_PATTERN = /(!?)\[((?:[^\[\]]|\[[^\]]*\])*)\]\(([^)]+)\)/g;

/** A fence line, toggling the fenced regions the way the renderer tracks them. */
const FENCE_PATTERN = /^\s*```/;

/**
 * The Host file URL one code link resolves to — its destination, declared
 * position and title — or `undefined` when the link stays exactly as
 * written. `inner` is the link's parenthesised inner: the destination plus
 * an optional title.
 */
function resolveCodeLink(workspace: string, inner: string): string | undefined {
  // A title may follow the destination; any other whitespace remainder is not
  // a link shape this module rewrites.
  const whitespace = inner.search(/\s/);
  const destination = whitespace === -1 ? inner : inner.slice(0, whitespace);
  const title = whitespace === -1 ? "" : inner.slice(whitespace);
  if (title !== "" && !/^\s+["'(]/.test(title)) {
    return undefined;
  }
  if (destination.startsWith("#") || URI_SCHEME_PATTERN.test(destination)) {
    // A pure anchor, or an external destination — a Windows drive spelling
    // included, which the scheme pattern reads as `C:`.
    return undefined;
  }
  const hash = destination.indexOf("#");
  const target = hash === -1 ? destination : destination.slice(0, hash);
  const fragment = hash === -1 ? "" : destination.slice(hash);
  let position = "";
  if (fragment !== "") {
    const line = LINE_POSITION_FRAGMENT.exec(fragment);
    if (!line) {
      // An anchor, or a position the Host contract cannot express (a range):
      // left as written rather than dropped or misclaimed.
      return undefined;
    }
    position = ":" + line[1];
  }
  if (target === "" || path.isAbsolute(target)) {
    return undefined;
  }
  const absolute = path.resolve(workspace, target);
  const relative = path.relative(workspace, absolute);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    // The destination escapes the workspace: not this surface's to open.
    return undefined;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absolute);
  } catch {
    // A missing target is left as written, never replaced by another file.
    return undefined;
  }
  if (!stat.isFile()) {
    return undefined;
  }
  return hostFileUrl(absolute) + position + title;
}

/**
 * The Markdown with its workspace-relative code links resolved to Host file
 * URLs. Everything that is not such a link — external destinations, anchors,
 * images, missing or escaping targets, fenced code — passes through
 * byte-for-byte.
 */
export function resolveWorkspaceCodeLinks(workspace: string, markdown: string): string {
  const lines = markdown.split("\n");
  const offsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }
  const replacements: { start: number; end: number; text: string }[] = [];
  let insideFence = false;
  lines.forEach((line, index) => {
    if (FENCE_PATTERN.test(line)) {
      insideFence = !insideFence;
      return;
    }
    if (insideFence) {
      return;
    }
    for (const match of line.matchAll(INLINE_LINK_PATTERN)) {
      if (match[1] === "!") {
        // An image, not a code link.
        continue;
      }
      const resolved = resolveCodeLink(workspace, match[3]);
      if (resolved === undefined) {
        continue;
      }
      replacements.push({
        start: offsets[index] + match.index!,
        end: offsets[index] + match.index! + match[0].length,
        text: "[" + match[2] + "](" + resolved + ")"
      });
    }
  });
  let resolved = markdown;
  for (const replacement of replacements.reverse()) {
    resolved =
      resolved.slice(0, replacement.start) + replacement.text + resolved.slice(replacement.end);
  }
  return resolved;
}
