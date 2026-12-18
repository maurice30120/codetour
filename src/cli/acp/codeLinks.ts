/**
 * The code links of a Step description, resolved for the ACP Playback Surface
 * (spec #446, ticket #451).
 *
 * The seam this ticket works at: before a Step Block's description is emitted
 * into the Host's panel, its workspace-relative code links are to be resolved
 * into the Host file URLs a click can open, reusing the one conversion of
 * `src/cli/hostFileUrl.ts` (ticket #448). Until that implementation lands,
 * this function is the pre-ticket behavior — the Markdown passes through
 * unchanged, links exactly as the author wrote them — and the tests pinned
 * against it are red.
 */

/**
 * The Markdown with its workspace-relative code links resolved to Host file
 * URLs. Everything that is not such a link — external destinations, anchors,
 * images, missing or escaping targets, fenced code — passes through
 * byte-for-byte.
 */
export function resolveWorkspaceCodeLinks(workspace: string, markdown: string): string {
  // The pre-ticket behavior: links reach the Host as the author wrote them.
  void workspace;
  return markdown;
}
