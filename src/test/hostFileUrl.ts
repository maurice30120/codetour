/**
 * The Zed agent panel's file-link handler, simulated from its measured parsing
 * so a test can read the target a click would open without a Host on the
 * machine (spec #446, ticket #448, panel-contract coherence fix).
 *
 * The measurement is Zed's `crates/acp_thread/src/mention.rs`, reached from
 * `crates/agent_ui/src/conversation_view/thread_view.rs`: the panel's `file`
 * arm accepts `file://`, percent-decodes the path and reads a `#L…` fragment as
 * a line position. The same panel rejects the OS-level `zed://file` shape as
 * `invalid zed url`; that listener is a different entry point and is not the
 * contract simulated here.
 *
 * This simulation is deliberately written independently of the product's
 * conversion (`src/cli/hostFileUrl.ts`): a decoder that shared the encoder's
 * logic could not disagree with it, and the point of the test is that the two
 * can.
 */

/** The literal scheme the agent panel's file arm accepts. */
const FILE_URL_PREFIX = "file://";

/** The path semantics of the machine the Host runs on. */
export type HostPathStyle = "windows" | "posix";

/** The path style of the machine this test runs on — the Host a CI job drives. */
export function localHostPathStyle(): HostPathStyle {
  return process.platform === "win32" ? "windows" : "posix";
}

/**
 * Whether a decoded path is absolute under Windows semantics: a drive letter
 * with a root (`C:/x`, `C:\x`) or a UNC root (`//server/share`,
 * `\\server\share`). A single leading separator is only a root, not an
 * absolute path — that is the distinction the panel's path conversion relies on.
 */
function isAbsoluteWindowsPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]{2}[^\\/]/.test(path);
}

/**
 * The path a click on `url` would open, as the agent panel decodes it.
 *
 * `style` is the path semantics of the machine the Host runs on, not of the
 * machine the test runs on, so a Windows-shaped target can be verified on any
 * CI platform; `localHostPathStyle()` answers the style of the Host a real
 * end-to-end test drives. A valid `#L…` fragment is position metadata, not part
 * of the file path, so it is validated and omitted from the returned path.
 */
export function parseHostFileUrl(url: string, style: HostPathStyle): string {
  if (!url.startsWith(FILE_URL_PREFIX)) {
    throw new Error(`Not a panel file URL (expected the ${FILE_URL_PREFIX} prefix): ${url}`);
  }
  const hash = url.indexOf("#");
  const target = hash === -1 ? url : url.slice(0, hash);
  const fragment = hash === -1 ? "" : url.slice(hash);
  if (fragment !== "" && !/^#L[1-9]\d*$/.test(fragment)) {
    throw new Error(`Not a panel line-position fragment: ${fragment}`);
  }
  const encodedPath = target.slice(FILE_URL_PREFIX.length);
  if (encodedPath === "") {
    throw new Error(`Not a panel file URL with a path: ${url}`);
  }
  // Percent-decode, as the panel does: `%XX` sequences become their UTF-8
  // bytes, and a `+` stays a `+` (no form decoding).
  const decoded = decodeURIComponent(encodedPath);
  if (!decoded.startsWith("/")) {
    // `file://server/share` is authority form: restore the double leading
    // slash on both styles. On POSIX this also preserves an implementation-
    // defined `//a/b` path instead of rejecting its round trip.
    return "//" + decoded;
  }
  // A drive path is `file:///C:/…`: the panel drops the slash before the drive.
  if (style === "windows" && decoded.startsWith("/") && isAbsoluteWindowsPath(decoded.slice(1))) {
    return decoded.slice(1);
  }
  return decoded;
}
