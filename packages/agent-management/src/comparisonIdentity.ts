/**
 * The four facts of a comparison, as the Tour declares them and as every
 * surface names them: the base side's file and commit, and the arrival side's.
 *
 * The shape crosses three layers — the package carries it in a Step Chat's
 * context, the core builds the complete unified diff of it (ADR 0043), and the
 * hosts resolve it — so it is declared once, here, and imported by each of
 * them. Before, the same four fields travelled under two names, one per side
 * of the package boundary, and a field added on one side silently diverged
 * from the other.
 */
export interface ComparisonIdentity {
  /** The Tour's declared path of the base side. */
  baseFile: string;
  /** The Git commit the base side is read at. */
  baseRef: string;
  /** The Tour's declared path of the arrival side. */
  file: string;
  /** The Git commit the arrival side is read at. */
  ref: string;
}

/**
 * The canonical spelling of a Tour-declared comparison path: the one form two
 * spellings are compared in (spec #446, ticket #448).
 *
 * Git paths are POSIX-separated on every platform, so a Windows-authored Tour
 * that spells separators as backslashes names the same path, and leading
 * `./` segments are spelling rather than path. Case is deliberately **not**
 * folded: a Git tree entry is case-sensitive on every platform, so two
 * spellings that differ only in case name different entries — folding them
 * could turn an honest "unavailable" comparison into a wrong one, with a side
 * read at a spelling its commit does not hold. The readers that look a path
 * up in a commit keep answering for the spelling they were given; this form
 * only decides whether two declared spellings name one path.
 */
export function canonicalComparisonPath(file: string): string {
  let canonical = file.replace(/\\/g, "/");
  while (canonical.startsWith("./")) {
    canonical = canonical.slice(2);
  }
  return canonical;
}

/** Whether two declared spellings name the same comparison path. */
export function sameComparisonPath(left: string, right: string): boolean {
  return canonicalComparisonPath(left) === canonicalComparisonPath(right);
}
