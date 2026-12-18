/**
 * The Host's open listener for file URLs, simulated from its measured parsing
 * so a test can read the target a click would open without a Host on the
 * machine (spec #446, ticket #448).
 *
 * The measurement is Zed's `crates/zed/src/zed/open_listener.rs`: the listener
 * does not parse the link as a URL — it strips the literal `zed://file`
 * prefix, percent-decodes the remainder, and then applies `url_path_to_path`
 * (`crates/util/src/paths.rs`), which drops one leading `/` only when what
 * follows is an absolute Windows path — a drive letter (`/C:/x` → `C:/x`) or
 * a UNC root — and leaves every other path untouched. Zed's own tests pin
 * `zed://file/C:/root/test.txt:10` → `C:/root/test.txt:10` and
 * `zed://file/C%3A/root/test.txt` → `C:/root/test.txt` on Windows.
 *
 * This simulation is deliberately written independently of the product's
 * conversion (`src/cli/hostFileUrl.ts`): a decoder that shared the encoder's
 * logic could not disagree with it, and the point of the test is that the two
 * can.
 */

/** The literal prefix the Host's open listener strips before decoding. */
const HOST_FILE_URL_PREFIX = "zed://file";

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
 * absolute path — that is the distinction `url_path_to_path` relies on.
 */
function isAbsoluteWindowsPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]{2}[^\\/]/.test(path);
}

/**
 * The path a click on `url` would open, as the Host's listener decodes it.
 *
 * `style` is the path semantics of the machine the Host runs on, not of the
 * machine the test runs on, so a Windows-shaped target can be verified on any
 * CI platform; `localHostPathStyle()` answers the style of the Host a real
 * end-to-end test drives.
 */
export function parseHostFileUrl(url: string, style: HostPathStyle): string {
  if (!url.startsWith(HOST_FILE_URL_PREFIX)) {
    throw new Error(`Not a Host file URL (expected the ${HOST_FILE_URL_PREFIX} prefix): ${url}`);
  }
  // Percent-decode, as `urlencoding::decode` does: `%XX` sequences become
  // their UTF-8 bytes, and a `+` stays a `+` (no form decoding).
  const decoded = decodeURIComponent(url.slice(HOST_FILE_URL_PREFIX.length));
  // `url_path_to_path`: on Windows, one leading `/` is dropped only when what
  // follows is itself an absolute Windows path.
  if (style === "windows" && decoded.startsWith("/") && isAbsoluteWindowsPath(decoded.slice(1))) {
    return decoded.slice(1);
  }
  return decoded;
}
