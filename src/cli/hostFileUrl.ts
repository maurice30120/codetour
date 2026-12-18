/**
 * The Host file URL of an absolute path: the one conversion that turns a
 * snapshot's absolute path into the target the Step Diff Link hands a click
 * (spec #446, ticket #448; ticket #451 reuses it for code links).
 *
 * The Host's open listener is measured, not assumed (Zed
 * `crates/zed/src/zed/open_listener.rs`): it does not parse the link as a
 * URL — it strips the literal `zed://file` prefix, percent-decodes the
 * remainder, and then applies `url_path_to_path` (`crates/util/src/paths.rs`),
 * which drops one leading `/` only when what follows is an absolute Windows
 * path. Zed's own tests pin `zed://file/C:/root/test.txt:10` →
 * `C:/root/test.txt:10` and `zed://file/C%3A/root/test.txt` →
 * `C:/root/test.txt`. The conversion therefore emits the **URL-path form** of
 * the absolute path, never a prefix concatenated with a native path — the
 * concatenation is what produced `zed://fileC:\...` on Windows, which no
 * listener can open.
 *
 * The URL-path form of each shape:
 *
 * - POSIX `/a/b c.ts` → `/a/b%20c.ts`; a backslash in a POSIX file name is a
 *   character, not a separator, and is escaped (`a\b.ts` → `a%5Cb.ts`).
 * - Windows drive `C:\a\b c.ts` → `/C:/a/b%20c.ts` — the leading `/` is what
 *   the listener drops before the drive letter.
 * - Windows UNC `\\server\share\a.ts` → `//server/share/a.ts` — the double
 *   leading slash survives the listener's single-slash rule and the OS opens
 *   it as a UNC path.
 * - Windows rooted `\a\b.ts` → `/a/b.ts`, which the listener leaves as the
 *   current drive's rooted path.
 *
 * Every segment is percent-encoded except the RFC 3986 unreserved characters
 * and the colon a drive letter or a POSIX file name carries, so the target
 * stays a valid Markdown link destination (no raw space, parenthesis, `#`,
 * `?` or `%`) and decodes back to the exact path. The shape is detected from
 * the path itself, not from the host platform, so one implementation serves
 * every platform and every CI job verifies every shape.
 */

/** The literal prefix the Host's open listener strips before decoding. */
export const HOST_FILE_URL_PREFIX = "zed://file";

/**
 * The characters a URL path segment carries literally: the RFC 3986
 * unreserved set, plus the colon a drive letter (`C:`) and a POSIX file name
 * use. Everything else — spaces, Unicode, `%`, `#`, `?`, parentheses,
 * backslashes — is percent-encoded as its UTF-8 bytes.
 */
const LITERAL_SEGMENT_CHARACTERS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:";

/** One path segment, percent-encoded as the Host's listener will decode it. */
function encodeSegment(segment: string): string {
  let encoded = "";
  for (const character of segment) {
    if (LITERAL_SEGMENT_CHARACTERS.includes(character)) {
      encoded += character;
    } else {
      for (const byte of Buffer.from(character, "utf8")) {
        encoded += "%" + byte.toString(16).toUpperCase().padStart(2, "0");
      }
    }
  }
  return encoded;
}

/**
 * The URL-path form of an absolute path: separators normalised to `/`, a
 * leading `/` added before a drive letter, the double leading slash of a UNC
 * path kept. A POSIX path keeps its backslashes — they are file-name
 * characters there, and the encoder escapes them.
 */
function urlPathForm(absolutePath: string): string {
  // A UNC path: two leading separators, in either spelling.
  if (/^[\\/]{2}/.test(absolutePath)) {
    return absolutePath.replace(/\\/g, "/");
  }
  // A drive letter with a root: `C:\x` or `C:/x`.
  if (/^[A-Za-z]:[\\/]/.test(absolutePath)) {
    return "/" + absolutePath.replace(/\\/g, "/");
  }
  // A Windows rooted path without a drive letter: `\x`.
  if (absolutePath.startsWith("\\")) {
    return absolutePath.replace(/\\/g, "/");
  }
  // A POSIX absolute path: backslashes are file-name characters, kept whole.
  if (absolutePath.startsWith("/")) {
    return absolutePath;
  }
  throw new Error(`The Host file URL needs an absolute path, not: ${absolutePath}`);
}

/**
 * The link target that opens `absolutePath` in the Host: the prefix the
 * listener strips, then the URL-path form of the path, segment by segment
 * encoded. A path that is not absolute is a programming error — the snapshot
 * paths this conversion serves are always absolute — and is refused rather
 * than silently resolved against the process's directory.
 */
export function hostFileUrl(absolutePath: string): string {
  return (
    HOST_FILE_URL_PREFIX +
    urlPathForm(absolutePath)
      .split("/")
      .map(encodeSegment)
      .join("/")
  );
}
