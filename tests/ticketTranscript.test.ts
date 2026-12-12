import { Collection } from "discord.js";
import { describe, expect, it } from "vitest";
import {
  LINK_REMOVED,
  buildTranscriptDocument,
  redactLinks,
  renderMarkdown,
  renderTranscriptMessage,
  renderVerificationSummary,
  type VerificationAccount,
} from "../src/services/tickets/ticketTranscript";

const CDN = "https://cdn.discordapp.com/attachments/111/222/war-base.png?ex=abc&hm=def";

/** Purpose: build a message with only the parts a test cares about. */
function message(parts: Record<string, unknown> = {}) {
  return {
    id: "1",
    content: "",
    createdTimestamp: Date.UTC(2026, 0, 2, 3, 4, 5),
    author: { id: "500", username: "alice" },
    embeds: [],
    attachments: new Collection(),
    stickers: new Collection(),
    ...parts,
  } as any;
}

describe("transcript link redaction", () => {
  it.each([
    CDN,
    "http://example.com/page",
    "<https://imgur.com/a/AbC12>",
    "imgur.com/AbC12",
    "prnt.sc/xyz123",
    "www.gyazo.com/deadbeef",
    "media.discordapp.net/attachments/1/2/x.webp",
    "data:image/png;base64,iVBORw0KGgo=",
    "attachment://war-base.png",
    "screenshot.PNG",
    "example.com/photo.jpg?size=large",
    "[my base](https://example.com/secret-path)",
    "||https://example.com/spoiler.gif||",
  ])("removes %s", (link) => {
    const cleaned = redactLinks(`look at ${link} please`);

    expect(cleaned).toContain(LINK_REMOVED);
    expect(cleaned).not.toMatch(/discordapp|imgur|gyazo|prnt\.sc|base64|secret-path|\.(png|jpg|webp|gif)/i);
  });

  it("stays fast on long text with no spaces", () => {
    const started = Date.now();
    for (const text of ["a".repeat(4000), "a.".repeat(2000), "a-".repeat(2000)]) {
      for (let index = 0; index < 50; index += 1) redactLinks(text);
    }
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("leaves ordinary conversation alone", () => {
    const text = "I'm TH16, weight 150k. Joining for 2-3 months and/or longer, e.g. all season. #2QG2C08UP";
    expect(redactLinks(text)).toBe(text);
  });
});

describe("transcript rendering", () => {
  it("keeps text but no attachment name, URL or bytes", () => {
    const html = renderTranscriptMessage(
      message({
        content: "here is my base",
        attachments: new Collection([["9", { id: "9", name: "war-base.png", url: CDN, proxyURL: CDN }]]),
      }),
    );

    expect(html).toContain("here is my base");
    expect(html).toContain("[1 attachment(s) not archived]");
    expect(html).not.toMatch(/war-base|discordapp/);
  });

  it("keeps embed text and drops every embed link and image", () => {
    const html = renderTranscriptMessage(
      message({
        embeds: [
          {
            title: "Apply",
            description: `Read ${CDN}`,
            url: "https://example.com/title-link",
            author: { name: "Dusk", iconURL: CDN, url: CDN },
            fields: [{ name: "Tag", value: "#ABC see example.com/x" }],
            footer: { text: "Ticket #1", iconURL: CDN },
            image: { url: CDN },
            thumbnail: { url: CDN },
          },
        ],
      }),
    );

    for (const text of ["Apply", "Read", "Dusk", "#ABC", "Ticket #1", "[embedded media not archived]"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toMatch(/https:|discordapp|example\.com/);
  });

  it("escapes markup so nothing in a message can run or load", () => {
    const html = buildTranscriptDocument(
      {
        number: 7,
        typeLabel: "<script>alert(1)</script>",
        openerUsername: '"><img src=x>',
        openerUserId: "500",
        closeRequestedByUserId: "600",
      },
      [
        renderTranscriptMessage(
          message({
            content: "<img src=x onerror=alert(1)> <a href='javascript:alert(1)'>hi</a>",
            author: { id: "500", username: "<b>eve</b>" },
          }),
        ),
      ],
    );

    expect(html).not.toMatch(/<script|<img|<a |<b>eve/);
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("default-src 'none'");
  });

  it("shows names for mentions and emoji instead of Discord markup", () => {
    const html = renderTranscriptMessage(
      message({
        content: "<@123> <@&456> <:fire:789>",
        mentions: {
          users: new Collection([["123", { username: "bob" }]]),
          roles: new Collection([["456", { name: "Staff" }]]),
        },
      }),
    );

    expect(html).toContain('<span class="mention">@bob</span> <span class="mention">@Staff</span> :fire:');
  });

  it("redacts links in forwarded messages", () => {
    const html = renderTranscriptMessage(
      message({ messageSnapshots: new Collection([["1", { content: `fwd ${CDN}` }]]) }),
    );

    expect(html).toContain("[forwarded message]");
    expect(html).not.toContain("discordapp");
  });
});

describe("transcript markdown", () => {
  it("renders headings, emphasis, lists, quotes and code blocks", () => {
    const html = renderMarkdown(
      "# Big\n## Mid\n**bold** *it* _it2_ __under__ ~~gone~~ `code`\n- one\n- two\n1. first\n2. second\n> quoted\n```js\nlet a = <b>1</b>;\n```",
    );

    expect(html).toContain('<h1 class="md">Big</h1>');
    expect(html).toContain('<h2 class="md">Mid</h2>');
    for (const tag of ["<strong>bold</strong>", "<em>it</em>", "<em>it2</em>", "<u>under</u>", "<s>gone</s>", "<code>code</code>"]) {
      expect(html).toContain(tag);
    }
    expect(html).toContain("<ul><li>one</li><li>two</li></ul>");
    expect(html).toContain("<ol><li>first</li><li>second</li></ol>");
    expect(html).toContain("<blockquote>quoted</blockquote>");
    expect(html).toContain("<pre><code>let a = &lt;b&gt;1&lt;/b&gt;;</code></pre>");
  });

  it("does not format inside code and never creates tags from user text", () => {
    const html = renderTranscriptMessage(
      message({ content: "`**not bold**` <script>x</script> [a](javascript:alert(1)) ![i](x) \uE010 0 \uE011 \uE000fake\uE001" }),
    );

    expect(html).toContain("<code>**not bold**</code>");
    expect(html).not.toMatch(/<script|<img|<a |javascript:\/\//);
    expect(html).not.toMatch(/[\uE000\uE001\uE010\uE011]|class="mention"/);
  });

  it("keeps a link-looking value out even inside code and quotes", () => {
    const html = renderTranscriptMessage(message({ content: `> see ${CDN}\n\`\`\`\n${CDN}\n\`\`\`` }));

    expect(html).not.toMatch(/discordapp|https:/);
    expect(html).toContain(LINK_REMOVED);
  });

  it("is deterministic", () => {
    const input = message({ content: "**same** text", embeds: [{ title: "T", color: 0x5865f2 }] });

    expect(renderTranscriptMessage(input)).toBe(renderTranscriptMessage(input));
  });
});

describe("transcript embed cards", () => {
  it("renders title, description, fields, footer and the sidebar colour", () => {
    const html = renderTranscriptMessage(
      message({
        embeds: [
          {
            title: "Apply",
            description: "**Welcome**",
            color: 0xff8800,
            fields: [
              { name: "Weight", value: "150k", inline: true },
              { name: "Notes", value: "- a\n- b", inline: false },
            ],
            footer: { text: "Ticket #1" },
          },
        ],
      }),
    );

    expect(html).toContain('border-left-color:#ff8800');
    expect(html).toContain('<div class="embed-title">Apply</div>');
    expect(html).toContain("<strong>Welcome</strong>");
    expect(html).toContain('class="field inline"');
    expect(html).toContain("<ul><li>a</li><li>b</li></ul>");
    expect(html).toContain('<div class="embed-footer">Ticket #1</div>');
  });

  it.each([-1, 0x1000000, 1.5, NaN, "red; background:url(x)", null, undefined])(
    "never lets embed colour %j reach the style attribute unchecked",
    (color) => {
      const html = renderTranscriptMessage(message({ embeds: [{ title: "x", color }] }));

      expect(html).toContain("border-left-color:#4f545c");
      expect(html).not.toContain("url(");
    },
  );
});

describe("transcript document", () => {
  const ticket = {
    number: 12,
    typeLabel: "FWA Clan",
    openerUsername: "alice",
    openerUserId: "500",
    closeRequestedByUserId: "600",
    createdAt: new Date("2026-12-01T10:00:00Z"),
    claimedByUserId: "700",
    claimedAt: new Date("2026-12-01T10:05:00Z"),
  };

  it("has a ticket summary, a dark responsive layout and no way to run or load anything", () => {
    const html = buildTranscriptDocument(ticket, [renderTranscriptMessage(message())], {
      people: { "600": "closer" },
      firstMessageAt: new Date("2026-12-01T10:01:00Z"),
      lastMessageAt: new Date("2026-12-01T11:00:00Z"),
    });

    for (const text of [
      "Ticket #12 · FWA Clan",
      "alice (500)",
      "closer (600)",
      "2026-12-01 10:00 UTC",
      "Claimed by",
      "2026-12-01 11:00 UTC",
      'name="viewport"',
      "@media (max-width:600px)",
      "background:#313338",
      "default-src 'none'",
      "base-uri 'none'",
    ]) {
      expect(html).toContain(text);
    }
    expect(html).not.toMatch(/<script|<link|<img|<iframe|src=|href=|@import|url\(/i);
  });

  it("escapes hostile summary values", () => {
    const html = buildTranscriptDocument({ ...ticket, typeLabel: "<script>x</script>", openerUsername: '"><img src=x>' }, []);

    expect(html).not.toMatch(/<script>x|<img/);
  });
});

describe("recruitment verification summary", () => {
  const account = (extra: Partial<VerificationAccount> = {}): VerificationAccount => ({
    playerTag: "#2QG2C08UP",
    playerName: "Iron <b>Chief</b>",
    claimedWeight: 150000,
    weightStatus: "APPROVED",
    weightRevision: 2,
    weightReasons: [],
    weightNote: null,
    weightDecidedByUserId: "900",
    weightDecidedAt: new Date("2026-12-02T08:30:00Z"),
    baseStatus: "REJECTED",
    baseRevision: 1,
    baseReasons: ["base_errors", "other"],
    baseNote: "see https://example.com/x",
    baseDecidedByUserId: "901",
    baseDecidedAt: new Date("2026-12-02T09:00:00Z"),
    ...extra,
  });

  it("shows player, weight, statuses, reviewer, time and reasons from the records", () => {
    const html = renderVerificationSummary([account()], { "900": "rep-one" });

    for (const text of [
      "Iron &lt;b&gt;Chief&lt;/b&gt;",
      "#2QG2C08UP",
      "150,000",
      "Approved",
      "rep-one (900)",
      "2026-12-02 08:30 UTC",
      "Needs correction",
      "901",
      "2026-12-02 09:00 UTC",
      "FWA base errors; Other",
      "r2",
      "r1",
    ]) {
      expect(html).toContain(text);
    }
    expect(html).not.toMatch(/example\.com|<b>/);
  });

  it.each(["NONE", "PENDING", "COMMITTING"])("does not infer approval or attribution for a %s component", (status) => {
    // A stale reviewer left on the row (e.g. from an earlier revision) must not be shown as a decision.
    const html = renderVerificationSummary([
      account({ weightStatus: status, baseStatus: status, weightDecidedByUserId: "900", baseDecidedByUserId: "901" }),
    ]);

    expect(html).not.toContain("Approved");
    expect(html).not.toMatch(/\(900\)|\(901\)|2026-12-02/);
  });

  it("does not attribute a decision that has a reviewer but no timestamp", () => {
    const html = renderVerificationSummary([account({ weightDecidedAt: null })]);

    expect(html).not.toContain("(900)");
  });

  it("is empty without recruitment and orders accounts by tag", () => {
    expect(renderVerificationSummary([])).toBe("");
    const html = renderVerificationSummary([account({ playerTag: "#PPP", playerName: "Second" }), account({ playerTag: "#CCC", playerName: "First" })]);

    expect(html.indexOf("First")).toBeLessThan(html.indexOf("Second"));
  });
});
