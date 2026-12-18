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
