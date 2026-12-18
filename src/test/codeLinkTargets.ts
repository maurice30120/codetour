/**
 * The shared fixture of the tests that read the code links a Step Block
 * carries (spec #446, tickets #448 and #451): one twelve-line file every
 * code-link test names, kept in one place so the copies cannot drift.
 */

/** Twelve lines, so the twelfth is a position a link can declare. */
export const GATEWAY = [
  "const alpha = 1;",
  "const beta = 2;",
  "const gamma = 3;",
  "const delta = 4;",
  "const epsilon = 5;",
  "const zeta = 6;",
  "const eta = 7;",
  "const theta = 8;",
  "const iota = 9;",
  "const kappa = 10;",
  "const lambda = 11;",
  "export const gateway = \"hop\";"
].join("\n");
