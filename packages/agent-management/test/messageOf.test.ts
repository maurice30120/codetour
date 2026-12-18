import { test } from "node:test";
import * as assert from "node:assert";
import { messageOf } from "../src/messageOf";

/**
 * The one extraction of an unknown failure's message. Every surface that
 * displayed `error instanceof Error ? error.message : String(error)` reads
 * this function instead, so the four shapes below are the whole contract:
 * what each of them displays may not change.
 */

test("an Error reports its own message", () => {
  assert.equal(messageOf(new Error("agent process exited")), "agent process exited");
});

test("a failure with an empty message reports nothing", () => {
  assert.equal(messageOf(new Error("")), "");
});

test("a thrown string reports itself, not a quoted rendering", () => {
  assert.equal(messageOf("git diff failed"), "git diff failed");
});

test("a value that is not an Error is rendered the way String renders it", () => {
  assert.equal(messageOf(undefined), "undefined");
  assert.equal(messageOf(42), "42");
  assert.equal(messageOf({ code: "ENOENT" }), "[object Object]");
});

test("an Error subclass reports its message, never its name", () => {
  class RequestFailure extends Error {}
  assert.equal(messageOf(new RequestFailure("Wrong Host.")), "Wrong Host.");
});
