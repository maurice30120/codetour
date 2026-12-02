import { palette } from "../palette";
import { WEB_READER_ASSETS } from "./web-assets.generated";

export interface WebReaderPageOptions {
  /** The per-response nonce the inline style and script carry (ADR 0007). */
  nonce: string;
}

/**
 * The one document the web reader serves: a static shell the pushed state
 * fills in, with the assets embedded in the CLI bundle (no CDN, no asset
 * route). The client renders only what the server sends, so the page carries
 * no Tour content of its own.
 */
export function createWebReaderPage(options: WebReaderPageOptions): string {
  // The palette stays the single visual contract of the terminal reader, the
  // static export and this page (ADR 0024): the stylesheet consumes the same
  // values through custom properties.
  const paletteVars = Object.entries(palette)
    .map(([name, value]) => "--codetour-" + name + ":" + value + ";")
    .join("");
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    "<title>CodeTour</title>" +
    '<style nonce="' + options.nonce + '">:root{' + paletteVars + "}" +
    WEB_READER_ASSETS["app.css"] + "</style></head><body>" +
    "<header><strong id=\"tour-title\">CodeTour</strong>" +
    '<span id="provenance"></span>' +
    '<button id="quit" type="button">Quit</button></header>' +
    "<main>" +
    '<section id="tours" aria-label="Tours and steps"><h2>Tours</h2>' +
    '<ul id="tour-list"></ul><h2>Steps</h2><ol id="rail"></ol></section>' +
    '<section id="article" aria-live="polite"><h1 id="step-title"></h1>' +
    '<p id="anchor"></p><div id="description"></div><div id="code"></div>' +
    '<p id="note" hidden></p></section>' +
    '<aside id="conversation" aria-label="Conversation"><h2>conversation</h2>' +
    '<p id="captured-provenance"></p><p id="connection-notice" role="status"></p>' +
    '<label>Agent <select id="agent-select"></select></label>' +
    '<button id="agent-connect" type="button">Connect</button>' +
    '<button id="agent-retry" type="button">Retry</button>' +
    '<label>Model <select id="model-select"></select></label>' +
    '<div id="conversation-history" aria-live="polite"></div>' +
    '<label for="conversation-question">Question</label>' +
    '<textarea id="conversation-question"></textarea>' +
    '<button id="conversation-send" type="button">Send</button>' +
    '<button id="conversation-stop" type="button">Stop</button>' +
    '<button id="conversation-clear" type="button">Clear</button></aside>' +
    "</main>" +
    '<script nonce="' + options.nonce + '">' + WEB_READER_ASSETS["app.js"] +
    "</script></body></html>";
}
