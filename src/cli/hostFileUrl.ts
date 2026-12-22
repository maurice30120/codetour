/**
 * The Host file URL of an absolute path: the one conversion that turns a
 * snapshot's absolute path into the target the Step Diff Link hands a panel
 * click (spec #446, ticket #448; ticket #451 reuses it for code links).
 *
 * The agent panel's link handler is measured, not assumed (Zed
 * `crates/acp_thread/src/mention.rs`, reached from
 * `crates/agent_ui/src/conversation_view/thread_view.rs`): its `file` arm
 * accepts `file://`, percent-decodes the path and reads a `#L…` fragment as a
 * line position. The OS-level `zed://file` listener is a different entry point;
 * the panel rejects that shape as `invalid zed url`, so this conversion never
 * emits it.
 *
 * The URL-path form of each shape:
 *
 * - POSIX `/a/b c.ts` → `file:///a/b%20c.ts`; a backslash in a POSIX file name
 *   is a character, not a separator, and is escaped (`a\b.ts` → `a%5Cb.ts`).
 * - Windows drive `C:\a\b c.ts` → `file:///C:/a/b%20c.ts`.
 * - Windows UNC `\\server\share\a.ts` → `file://server/share/a.ts`, with the
 *   server as the URL authority.
 * - Windows rooted `\a\b.ts` → `file:///a/b.ts`.
 *
 * Every segment is percent-encoded except the RFC 3986 unreserved characters
 * and the colon a drive letter or a POSIX file name carries, so the target
 * stays a valid Markdown link destination (no raw space, parenthesis, `#`,
 * `?` or `%`) and decodes back to the exact path. The shape is detected from
 * the path itself, not from the host platform, so one implementation serves
 * every platform and every CI job verifies every shape.
 */

/** The literal scheme the agent panel's file arm accepts. */
const FILE_URL_PREFIX = "file://";

/**
 * The characters a URL path segment carries literally: the RFC 3986
 * unreserved set, plus the colon a drive letter (`C:`) and a POSIX file name
 * use. Everything else — spaces, Unicode, `%`, `#`, `?`, parentheses,
 * backslashes — is percent-encoded as its UTF-8 bytes.
 */
const LITERAL_SEGMENT_CHARACTERS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:";

/** One path segment, percent-encoded as the panel will decode it. */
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
 * The link target that opens `absolutePath` in the agent panel. A UNC path
 * puts its server in the URL authority (`file://server/share`); every other
 * absolute form follows `file://` with its leading slash (`file:///…`). A path
 * that is not absolute is a programming error and is refused rather than
 * silently resolved against the process's directory.
 */
export function hostFileUrl(absolutePath: string): string {
  const encodedPath = urlPathForm(absolutePath)
    .split("/")
    .map(encodeSegment)
    .join("/");
  return (/^[\\/]{2}/.test(absolutePath) ? "file:" : FILE_URL_PREFIX) + encodedPath;
}
