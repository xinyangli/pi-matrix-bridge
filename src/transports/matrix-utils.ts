/**
 * Pure utility functions for Matrix transport.
 * Extracted for testability — no SDK or network dependencies.
 */
import MarkdownIt, { type Token } from "markdown-it";


/** Small note prepended to the first message delivered after a rate-limit backoff. */
export const RATE_LIMIT_NOTE = "⏳ *(delayed — rate limited)*";

/** Default backoff when the server returns a 429 without a retry_after hint. */
const DEFAULT_RETRY_AFTER_MS = 1000;

/**
 * Extract the rate-limit backoff (in ms) from a thrown Matrix error.
 *
 * Returns the time to wait before retrying if the error is a rate-limit (429 /
 * M_LIMIT_EXCEEDED, or any error carrying a retry_after hint), otherwise null.
 * Reads defensively from both the typed `retryAfterMs` field and the raw
 * `body.retry_after_ms`, since either may be present depending on the call path.
 */
export function getRetryAfterMs(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const e = err as {
    statusCode?: number;
    errcode?: string;
    retryAfterMs?: number;
    body?: { errcode?: string; retry_after_ms?: number };
  };

  const hint = e.retryAfterMs ?? e.body?.retry_after_ms;
  const isRateLimited =
    e.statusCode === 429 ||
    e.errcode === "M_LIMIT_EXCEEDED" ||
    e.body?.errcode === "M_LIMIT_EXCEEDED" ||
    typeof hint === "number";

  if (!isRateLimited) return null;
  return typeof hint === "number" && hint > 0 ? hint : DEFAULT_RETRY_AFTER_MS;
}

/* @pi-matrix-bridge/matrix-markdown-v4
 *
 * Markdown -> Matrix `org.matrix.custom.html`, backed by markdown-it (CommonMark
 * plus GFM tables/strikethrough). No hand-rolled parsing.
 *
 * Allowlist enforcement:
 *   - `html: false` means raw HTML in the message is escaped, never emitted.
 *   - The default preset only produces tags Matrix allows; the two exceptions
 *     are handled by renderer overrides: GFM strikethrough emits <s> (Matrix
 *     has none), so s_open/s_close render <del>; images would be external
 *     loads, so the image rule emits the alt text (or URL) as text.
 *   - Links keep only their href (markdown-it escapes attribute values);
 *     javascript:, vbscript:, data: and file: destinations are rejected before
 *     rendering, so no unsafe anchor is produced.
 *
 * `breaks: true` keeps single newlines meaningful (<br>), matching agent
 * replies that Matrix clients would otherwise reflow. `typographer: false`
 * keeps quotes and dashes verbatim.
 */

/** Escape HTML special characters */
export function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
  typographer: false,
});

/* Matrix has no <s>; GFM strikethrough must render as <del>. */
md.renderer.rules.s_open = () => "<del>";
md.renderer.rules.s_close = () => "</del>";

/* No external loads: an image becomes its alt text (or its URL as text). */
md.renderer.rules.image = (tokens, idx) => {
  const token = tokens[idx];
  return escapeHtml(String(token.content || token.attrGet("src") || ""));
};

/* Keep <a> to the Matrix allowlist: href only, no title/target extras. */
md.renderer.rules.link_open = (tokens, idx, options, _env, self) => {
  const token = tokens[idx];
  const href = token.attrGet("href");
  token.attrs = href === null ? null : [["href", href]];
  return self.renderToken(tokens, idx, options);
};

/* Schemes Matrix must never see. Control characters and surrounding
 * whitespace are stripped first so `java\tscript:` cannot slip through. */
const UNSAFE_SCHEME = /^(?:javascript|vbscript|data|file):/;

function isSafeLink(url: string): boolean {
  const normalized = String(url).replace(/[\u0000-\u0020\u007f]+/g, "").toLowerCase();
  return !UNSAFE_SCHEME.test(normalized);
}

/* Parse links even when their scheme is unsafe, then drop the anchor and keep
 * its label. markdown-it's stock validator leaves the whole `[label](url)`
 * source as literal text instead. The token stream is the enforcement point:
 * the renderer never sees an unsafe link_open afterwards. */
md.validateLink = () => true;

function stripUnsafeLinks(tokens: Token[]): void {
  for (const token of tokens) {
    if (token.type !== "inline" || !token.children) {
      continue;
    }
    const children = token.children;
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i];
      if (child.type !== "link_open" || isSafeLink(String(child.attrGet("href") || ""))) {
        continue;
      }
      children.splice(i, 1);
      for (let j = i; j < children.length; j += 1) {
        if (children[j].type === "link_close") {
          children.splice(j, 1);
          break;
        }
      }
    }
  }
}

/* A message has markdown when the parsed token stream contains anything beyond
 * plain paragraph text (headings, lists, fences, tables, emphasis, links,
 * images, line breaks, ...). */
function isPlain(tokens: Token[]): boolean {
  for (const token of tokens) {
    if (token.type === "inline") {
      if (token.children?.some((child) => child.type !== "text")) {
        return false;
      }
    } else if (token.type !== "paragraph_open" && token.type !== "paragraph_close") {
      return false;
    }
  }
  return true;
}

/** Convert markdown to Matrix HTML. Returns plain body + optional formatted HTML. */
export function formatForMatrix(text: string): { body: string; formattedBody?: string } {
  const source = String(text);
  const env = {};
  const tokens = md.parse(source, env);
  const hasFormatting = !isPlain(tokens);
  stripUnsafeLinks(tokens);
  if (!hasFormatting) {
    return { body: source };
  }
  return { body: source, formattedBody: md.renderer.render(tokens, md.options, env) };
}

/**
 * Determine whether to skip a Matrix room event before processing.
 * Returns a reason string if the event should be skipped, or null if it should be processed.
 */
export function shouldSkipEvent(
  event: { sender?: string; origin_server_ts?: number; content?: any },
  botUserId: string,
  connectedAt: number,
  joinedRooms: Set<string>,
  roomId: string
): string | null {
  // Ignore own messages
  if (event.sender === botUserId) return "own_message";

  // Skip events from before this connection (stale replay from initial sync)
  const eventTs = event.origin_server_ts || 0;
  if (eventTs < connectedAt) return "stale";

  // Only process text messages
  const content = event.content;
  if (!content || content.msgtype !== "m.text" || !content.body) return "not_text";

  // Ignore edits (we only process original messages)
  if (content["m.new_content"]) return "edit";

  // Skip events from rooms we're not in (cached, no API call)
  if (!joinedRooms.has(roomId)) return "not_joined";

  return null;
}

/** Extract Matrix username (localpart) from a full MXID like @user:matrix.org */
export function extractUsername(userId: string): string {
  return userId.replace(/^@/, "").replace(/:.*$/, "");
}

/**
 * Check if bot was mentioned, matching either:
 *  - the full MXID `@user:server`
 *  - `@localpart` as a leading-@ word (avoids false-positives on bare names)
 */
export function wasBotMentioned(messageText: string, botUserId: string): boolean {
  if (messageText.includes(botUserId)) return true;
  const localpart = extractUsername(botUserId);
  if (!localpart) return false;
  const re = new RegExp(`@${escapeRegExp(localpart)}\\b`, "i");
  return re.test(messageText);
}

/** Strip bot mention from message text — symmetric with wasBotMentioned */
export function stripBotMention(text: string, botUserId: string): string {
  const localpart = extractUsername(botUserId);
  let out = text.replace(new RegExp(escapeRegExp(botUserId), "g"), "");
  if (localpart) {
    out = out.replace(new RegExp(`@${escapeRegExp(localpart)}\\b`, "gi"), "");
  }
  return out.trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
