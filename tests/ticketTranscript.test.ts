import { Collection } from "discord.js";
import { describe, expect, it } from "vitest";
import {
  LINK_REMOVED,
  buildTranscriptDocument,
  redactLinks,
  renderTranscriptMessage,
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

    expect(html).toContain("@bob @Staff :fire:");
  });

  it("redacts links in forwarded messages", () => {
    const html = renderTranscriptMessage(
      message({ messageSnapshots: new Collection([["1", { content: `fwd ${CDN}` }]]) }),
    );

    expect(html).toContain("[forwarded message]");
    expect(html).not.toContain("discordapp");
  });
});
