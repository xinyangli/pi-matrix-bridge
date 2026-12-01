import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  escapeHtml,
  extractUsername,
  formatForMatrix,
  getRetryAfterMs,
  shouldSkipEvent,
  stripBotMention,
  wasBotMentioned,
} from "./matrix-utils.js";

// ─── getRetryAfterMs ──────────────────────────────────────────

describe("getRetryAfterMs", () => {
  it("reads the typed retryAfterMs field", () => {
    expect(getRetryAfterMs({ statusCode: 429, retryAfterMs: 1856 })).toBe(1856);
  });

  it("falls back to the raw body.retry_after_ms", () => {
    expect(
      getRetryAfterMs({ statusCode: 429, body: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 2000 } })
    ).toBe(2000);
  });

  it("uses a default backoff for a 429 with no hint", () => {
    expect(getRetryAfterMs({ statusCode: 429 })).toBe(1000);
  });

  it("treats M_LIMIT_EXCEEDED as rate-limited even without a 429 status", () => {
    expect(getRetryAfterMs({ errcode: "M_LIMIT_EXCEEDED" })).toBe(1000);
  });

  it("returns null for a non-rate-limit error", () => {
    expect(getRetryAfterMs({ statusCode: 403, errcode: "M_FORBIDDEN" })).toBeNull();
  });

  it("returns null for a plain Error", () => {
    expect(getRetryAfterMs(new Error("boom"))).toBeNull();
  });

  it("returns null for null/undefined", () => {
    expect(getRetryAfterMs(undefined)).toBeNull();
    expect(getRetryAfterMs(null)).toBeNull();
  });
});

// ─── escapeHtml ───────────────────────────────────────────────

describe("escapeHtml", () => {
  it("escapes ampersand", () => {
    expect(escapeHtml("a & b")).toBe("a &amp; b");
  });

  it("escapes angle brackets", () => {
    expect(escapeHtml("<script>")).toBe("&lt;script&gt;");
  });

  it("escapes double quotes", () => {
    expect(escapeHtml('say "hello"')).toBe("say &quot;hello&quot;");
  });

  it("handles all special chars together", () => {
    expect(escapeHtml('<a href="x">&')).toBe("&lt;a href=&quot;x&quot;&gt;&amp;");
  });

  it("returns plain text unchanged", () => {
    expect(escapeHtml("hello world")).toBe("hello world");
  });

  it("handles empty string", () => {
    expect(escapeHtml("")).toBe("");
  });
});

// ─── formatForMatrix ──────────────────────────────────────────

describe("formatForMatrix (markdown-it)", () => {
  const ALLOWED_TAGS = new Set([
    "a", "blockquote", "br", "code", "del", "em",
    "h1", "h2", "h3", "h4", "h5", "h6", "hr",
    "li", "ol", "p", "pre", "strong",
    "table", "tbody", "td", "th", "thead", "tr", "ul",
  ]);

  function formatted(text: string): string {
    const result = formatForMatrix(text);
    expect(result.body).toBe(text);
    expect(typeof result.formattedBody, `expected formattedBody for: ${text}`).toBe("string");
    return result.formattedBody as string;
  }

  function plain(text: string): void {
    expect(formatForMatrix(text)).toEqual({ body: text });
  }

  function expectAllowlisted(html: string): void {
    for (const match of html.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g)) {
      expect(ALLOWED_TAGS.has(match[1].toLowerCase()), `unexpected tag <${match[1]}> in: ${html}`).toBe(true);
    }
    expect(/\sstyle=/.test(html)).toBe(false);
  }

  it("plain text passes through without formattedBody", () => {
    plain("hello world, 50% done");
    plain("snake_case_name");
    plain("issue #42 is fixed");
    plain("2 * 3 = 6");
    plain("");
  });

  it("nested emphasis resolves like CommonMark", () => {
    expect(formatted("**b *i***")).toBe("<p><strong>b <em>i</em></strong></p>\n");
  });

  it("intra-word underscores are literal", () => {
    expect(formatted("**b** snake_case_name")).toBe("<p><strong>b</strong> snake_case_name</p>\n");
  });

  it("GFM table with inline formatting", () => {
    expect(formatted("| Name | Value |\n| --- | --- |\n| a | **b** |")).toBe(
      "<table>\n<thead>\n<tr>\n<th>Name</th>\n<th>Value</th>\n</tr>\n</thead>\n" +
        "<tbody>\n<tr>\n<td>a</td>\n<td><strong>b</strong></td>\n</tr>\n</tbody>\n</table>\n"
    );
  });

  it("nested unordered/ordered lists", () => {
    expect(formatted("- one\n- two\n  1. a\n  2. b")).toBe(
      "<ul>\n<li>one</li>\n<li>two\n<ol>\n<li>a</li>\n<li>b</li>\n</ol>\n</li>\n</ul>\n"
    );
  });

  it("fenced code keeps language and escapes < and &", () => {
    const output = formatted("```js\nconst a = 1 < 2 && 3;\n```");
    expect(output).toBe('<pre><code class="language-js">const a = 1 &lt; 2 &amp;&amp; 3;\n</code></pre>\n');
    expect(output).not.toContain("<br>");
  });

  it("inline code is not re-interpreted", () => {
    expect(formatted("use `**not bold** & <x>` here")).toBe(
      "<p>use <code>**not bold** &amp; &lt;x&gt;</code> here</p>\n"
    );
  });

  it("strikethrough renders as <del>, never <s>", () => {
    const output = formatted("~~gone~~");
    expect(output).toBe("<p><del>gone</del></p>\n");
    expect(output).not.toContain("<s>");
  });

  it("link hrefs are escaped", () => {
    expect(formatted("[docs](https://example.com/?a=1&b=2)")).toBe(
      '<p><a href="https://example.com/?a=1&amp;b=2">docs</a></p>\n'
    );
  });

  it("javascript: link keeps its label and loses the anchor", () => {
    const output = formatted("[x](javascript:alert(1))");
    expect(output).toBe("<p>x</p>\n");
    expect(output).not.toContain("href");
    expect(output.toLowerCase()).not.toContain("javascript:");
  });

  it("data: and file: links are dropped the same way", () => {
    expect(formatted("[x](data:text/html,hi)")).toBe("<p>x</p>\n");
    expect(formatted("[x](file:///etc/passwd)")).toBe("<p>x</p>\n");
  });

  it("images are neutralised without external loads", () => {
    const output = formatted("![alt text](https://example.com/x.png)");
    expect(output).toBe("<p>alt text</p>\n");
    expect(output).not.toContain("<img");
  });

  it("ATX headings", () => {
    expect(formatted("# Title\n\n## Sub *x*")).toBe("<h1>Title</h1>\n<h2>Sub <em>x</em></h2>\n");
  });

  it("blockquote", () => {
    expect(formatted("> quote **bold**")).toBe(
      "<blockquote>\n<p>quote <strong>bold</strong></p>\n</blockquote>\n"
    );
  });

  it("horizontal rule", () => {
    expect(formatted("a\n\n---\n\nb")).toBe("<p>a</p>\n<hr>\n<p>b</p>\n");
  });

  it("breaks:true turns a single newline into <br>", () => {
    expect(formatted("line1\nline2")).toBe("<p>line1<br>\nline2</p>\n");
  });

  it("raw HTML is escaped, never emitted", () => {
    const output = formatted("**x** <script>alert(1)</script>");
    expect(output).toBe("<p><strong>x</strong> &lt;script&gt;alert(1)&lt;/script&gt;</p>\n");
    expect(output).not.toContain("<script");
  });

  it("realistic agent reply with heading, table, fence and list", () => {
    const markdown = [
      "## Run summary",
      "",
      "The build **succeeded** with `42` tests:",
      "",
      "| Check | Result |",
      "| --- | --- |",
      "| build | **pass** |",
      "| tests | `42 passed` |",
      "",
      "1. artifact pushed",
      "2. tagged as ~~v0.1~~ v0.2",
      "",
      "```sh",
      "nix-build ./pi-matrix-bridge -A 'x < y'",
      "```",
      "",
      "> regression suite is green",
    ].join("\n");

    const output = formatted(markdown);
    expect(output.startsWith("<h2>Run summary</h2>\n")).toBe(true);
    expect(output).toContain("<strong>succeeded</strong> with <code>42</code> tests");
    expect(output).toContain(
      "<table>\n<thead>\n<tr>\n<th>Check</th>\n<th>Result</th>\n</tr>\n</thead>\n" +
        "<tbody>\n<tr>\n<td>build</td>\n<td><strong>pass</strong></td>\n</tr>\n" +
        "<tr>\n<td>tests</td>\n<td><code>42 passed</code></td>\n</tr>\n</tbody>\n</table>"
    );
    expect(output).toContain("<ol>\n<li>artifact pushed</li>\n<li>tagged as <del>v0.1</del> v0.2</li>\n</ol>");
    expect(output).toContain(
      '<pre><code class="language-sh">nix-build ./pi-matrix-bridge -A \'x &lt; y\'\n</code></pre>'
    );
    expect(output).toContain("<blockquote>\n<p>regression suite is green</p>\n</blockquote>");
    expectAllowlisted(output);
  });
});

describe("shouldSkipEvent", () => {
  const botUserId = "@bot:matrix.org";
  const connectedAt = 1000;
  const joinedRooms = new Set(["!room1:matrix.org", "!room2:matrix.org"]);

  function makeEvent(overrides: Record<string, any> = {}) {
    return {
      sender: "@user:matrix.org",
      origin_server_ts: 2000,
      content: { msgtype: "m.text", body: "hello" },
      ...overrides,
    };
  }

  it("returns null for a valid message", () => {
    expect(shouldSkipEvent(makeEvent(), botUserId, connectedAt, joinedRooms, "!room1:matrix.org")).toBeNull();
  });

  it("skips own messages", () => {
    expect(shouldSkipEvent(makeEvent({ sender: botUserId }), botUserId, connectedAt, joinedRooms, "!room1:matrix.org"))
      .toBe("own_message");
  });

  it("skips stale events (before connectedAt)", () => {
    expect(shouldSkipEvent(makeEvent({ origin_server_ts: 500 }), botUserId, connectedAt, joinedRooms, "!room1:matrix.org"))
      .toBe("stale");
  });

  it("skips events at exactly connectedAt (boundary: < not <=)", () => {
    // connectedAt=1000, event ts=1000 → NOT stale (< is strict)
    expect(shouldSkipEvent(makeEvent({ origin_server_ts: 1000 }), botUserId, connectedAt, joinedRooms, "!room1:matrix.org"))
      .toBeNull();
  });

  it("skips events with ts=999 (one below connectedAt)", () => {
    expect(shouldSkipEvent(makeEvent({ origin_server_ts: 999 }), botUserId, connectedAt, joinedRooms, "!room1:matrix.org"))
      .toBe("stale");
  });

  it("skips non-text messages", () => {
    expect(shouldSkipEvent(makeEvent({ content: { msgtype: "m.image", body: "photo" } }), botUserId, connectedAt, joinedRooms, "!room1:matrix.org"))
      .toBe("not_text");
  });

  it("skips messages with no content", () => {
    expect(shouldSkipEvent(makeEvent({ content: undefined }), botUserId, connectedAt, joinedRooms, "!room1:matrix.org"))
      .toBe("not_text");
  });

  it("skips messages with no body", () => {
    expect(shouldSkipEvent(makeEvent({ content: { msgtype: "m.text" } }), botUserId, connectedAt, joinedRooms, "!room1:matrix.org"))
      .toBe("not_text");
  });

  it("skips edits (m.new_content present)", () => {
    expect(shouldSkipEvent(
      makeEvent({ content: { msgtype: "m.text", body: "edited", "m.new_content": { body: "new" } } }),
      botUserId, connectedAt, joinedRooms, "!room1:matrix.org"
    )).toBe("edit");
  });

  it("skips events from rooms not in joinedRooms", () => {
    expect(shouldSkipEvent(makeEvent(), botUserId, connectedAt, joinedRooms, "!unknown:matrix.org"))
      .toBe("not_joined");
  });

  it("handles missing origin_server_ts (defaults to 0, always stale)", () => {
    expect(shouldSkipEvent(makeEvent({ origin_server_ts: undefined }), botUserId, connectedAt, joinedRooms, "!room1:matrix.org"))
      .toBe("stale");
  });
});

// ─── extractUsername ──────────────────────────────────────────

describe("extractUsername", () => {
  it("extracts localpart from full MXID", () => {
    expect(extractUsername("@alice:matrix.org")).toBe("alice");
  });

  it("handles homeserver with port", () => {
    expect(extractUsername("@bob:localhost:8448")).toBe("bob");
  });

  it("handles already plain username", () => {
    expect(extractUsername("charlie")).toBe("charlie");
  });

  it("handles MXID without @ prefix", () => {
    expect(extractUsername("dave:matrix.org")).toBe("dave");
  });
});

// ─── wasBotMentioned ─────────────────────────────────────────

describe("wasBotMentioned", () => {
  const botUserId = "@pibot:matrix.org";

  it("detects full MXID mention", () => {
    expect(wasBotMentioned("hey @pibot:matrix.org do this", botUserId)).toBe(true);
  });

  it("detects @localpart mention (case-insensitive)", () => {
    expect(wasBotMentioned("hey @Pibot do this", botUserId)).toBe(true);
  });

  it("detects lowercase @localpart", () => {
    expect(wasBotMentioned("@pibot help", botUserId)).toBe(true);
  });

  it("returns false when not mentioned", () => {
    expect(wasBotMentioned("hello world", botUserId)).toBe(false);
  });

  it("returns false for bare localpart without @ (avoids false positives on names)", () => {
    // "pibot" appearing in casual chat without @ shouldn't be a mention
    expect(wasBotMentioned("pibot help", botUserId)).toBe(false);
  });

  it("returns false for partial match that isn't the localpart", () => {
    expect(wasBotMentioned("pi is great", botUserId)).toBe(false);
  });
});

// ─── stripBotMention ─────────────────────────────────────────

describe("stripBotMention", () => {
  const botUserId = "@pibot:matrix.org";

  it("strips full MXID mention", () => {
    expect(stripBotMention("@pibot:matrix.org help me", botUserId)).toBe("help me");
  });

  it("strips multiple mentions", () => {
    expect(stripBotMention("@pibot:matrix.org hey @pibot:matrix.org", botUserId)).toBe("hey");
  });

  it("returns original text when no mention present", () => {
    expect(stripBotMention("hello world", botUserId)).toBe("hello world");
  });

  it("handles mention at end of message", () => {
    expect(stripBotMention("help @pibot:matrix.org", botUserId)).toBe("help");
  });

  it("handles message that is only the mention", () => {
    expect(stripBotMention("@pibot:matrix.org", botUserId)).toBe("");
  });
});

// ─── Property tests ───────────────────────────────────────────

describe("formatForMatrix properties", () => {
  it("body always equals original input (preservation)", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        expect(formatForMatrix(text).body).toBe(text);
      })
    );
  });

  it("does not emit a formattedBody for plain words", () => {
    const words = fc.array(fc.constantFrom("alpha", "beta", "gamma", "42", ",", "."), { maxLength: 8 });
    fc.assert(
      fc.property(words, (parts) => {
        const text = parts.join(" ");
        expect(formatForMatrix(text).formattedBody).toBeUndefined();
      })
    );
  });
});

describe("stripBotMention properties", () => {
  it("result never contains the bot MXID (verification)", () => {
    // Generate valid-ish MXIDs: @localpart:server
    const localpart = fc.string({ minLength: 1, maxLength: 10 }).filter((s) => !/[@: ]/.test(s) && s.length > 0);
    const server = fc.string({ minLength: 1, maxLength: 10 }).filter((s) => !/[@: ]/.test(s) && s.length > 0);
    const mxid = fc.tuple(localpart, server).map(([user, host]) => `@${user}:${host}`);

    fc.assert(
      fc.property(mxid, fc.string(), (botId, prefix) => {
        const text = `${prefix} ${botId} some text`;
        const result = stripBotMention(text, botId);
        expect(result).not.toContain(botId);
      })
    );
  });
});

describe("escapeHtml properties", () => {
  it("output never contains raw <, >, &, or \" (except as entities)", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        const result = escapeHtml(text);
        // After escaping, the only < > & " should be inside entity sequences
        const withoutEntities = result
          .replace(/&amp;/g, "")
          .replace(/&lt;/g, "")
          .replace(/&gt;/g, "")
          .replace(/&quot;/g, "");
        expect(withoutEntities).not.toMatch(/[<>"&]/);
      })
    );
  });
});

// Excluded from testing (design decisions / integration-only, verified by inspection):
// - connect()/disconnect() lifecycle (requires real MatrixClient)
// - sendMessage()/sendTyping() (thin SDK wrappers)
// - index.ts wiring (env var reading, command handler plumbing)
// - Widget abbreviation (mx)
