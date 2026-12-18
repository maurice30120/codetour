import { test } from "node:test";
import * as assert from "node:assert/strict";
import { contextNoticeHtml } from "./markdown";

/**
 * The one render of a Step Context notice. Three places display it inside the
 * reading webview — the Step's own source diagnostic above the description,
 * the notice a question carries in the server-rendered log, and the same
 * notice when the panel repaints the log from a pushed message — so the block
 * is produced here once and placed, never rebuilt.
 */

test("a Step Context notice is one paragraph of the conversation's notice class", () => {
  assert.equal(
    contextNoticeHtml("The anchor was not found; the whole file is sent."),
    '<p class="step-chat-context-notice">The anchor was not found; the whole file is sent.</p>'
  );
});

test("the displayed Step's notice announces itself to assistive technology", () => {
  assert.equal(
    contextNoticeHtml("binary file not displayable", { status: true }),
    '<p class="step-chat-context-notice" role="status">binary file not displayable</p>'
  );
});

test("a notice escapes what the Step Context reported", () => {
  assert.equal(
    contextNoticeHtml('<script>alert("o\'clock")</script>'),
    '<p class="step-chat-context-notice">&lt;script&gt;alert(&quot;o&#39;clock&quot;)&lt;/script&gt;</p>'
  );
});
