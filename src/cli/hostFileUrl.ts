/**
 * The Host file URL of an absolute path: the one conversion that turns a
 * snapshot's absolute path into the target the Step Diff Link hands a click
 * (spec #446, ticket #448; ticket #451 reuses it for code links).
 *
 * The contract is pinned by `hostFileUrl.test.ts` against the Host's measured
 * parsing, recorded in `src/test/hostFileUrl.ts`.
 */

/** The literal prefix the Host's open listener strips before decoding. */
export const HOST_FILE_URL_PREFIX = "zed://file";

/**
 * The link target that opens `absolutePath` in the Host.
 */
export function hostFileUrl(absolutePath: string): string {
  return HOST_FILE_URL_PREFIX + absolutePath;
}
