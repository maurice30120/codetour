/**
 * The shared fixture and read-back helpers of the tests that read the code
 * links a Step Block carries (spec #446, tickets #448 and #451): the
 * twelve-line file a code link names, the target of a Markdown link, every
 * Host file URL target a Markdown carries, and the path a click on a target
 * opens — read back the way the Host's open listener decodes it. The listener
 * itself is simulated independently in `hostFileUrl.ts`, on purpose: a decoder
 * that shared the encoder's logic could not disagree with it.
 */
import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { localHostPathStyle, parseHostFileUrl } from "./hostFileUrl";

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

/** A Host file URL target, as the Markdown carries it. */
const HOST_FILE_TARGET_PATTERN = /zed:\/\/file[^)\s]*/g;

/** The destination of the link `[text](…)`, as the Markdown carries it. */
export function linkTarget(markdown: string, text: string): string {
  const open = markdown.indexOf("[" + text + "](");
  assert.ok(open >= 0, `expected the link [${text}](…) in:\n${markdown}`);
  const start = open + text.length + 3;
  return markdown.slice(start, markdown.indexOf(")", start));
}

/** Every Host file URL target the Markdown carries. */
export function hostFileTargets(markdown: string): string[] {
  return [ ...markdown.matchAll(HOST_FILE_TARGET_PATTERN) ].map(match => match[0]);
}

/** The Markdown with every Host file URL target removed. */
export function withoutHostFileTargets(markdown: string): string {
  return markdown.replace(HOST_FILE_TARGET_PATTERN, "");
}

/**
 * The path a click on `target` opens, read back the way the Host's open
 * listener decodes it (ticket #448): the simulated listener's decode, with
 * the Host contract's `:line` position suffix stripped — `PathWithPosition`
 * parses that suffix out of every path the Host opens, so a target that
 * carries none is returned unchanged.
 */
export function hostFileTargetPath(target: string): string {
  return parseHostFileUrl(target, localHostPathStyle()).replace(/:\d+$/, "");
}

/** The bytes a click on `target` opens, read back through the simulated listener. */
export function readHostFileTarget(target: string): string {
  return readFileSync(hostFileTargetPath(target), "utf8");
}
