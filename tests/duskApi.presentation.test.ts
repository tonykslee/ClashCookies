import { describe, expect, it } from "vitest";
import {
  toPublicImageUrl,
  toPublicLayoutLink,
  toPublicText,
} from "../src/services/api/publicLayoutPresentation";

const ID = "123456789012345678";
const CANONICAL = "https://link.clashofclans.com/en?action=OpenLayout&id=TH18%3AWB%3AAbc_-123";

describe("toPublicLayoutLink", () => {
  it("keeps an already canonical link unchanged", () => {
    expect(toPublicLayoutLink(CANONICAL)).toBe(CANONICAL);
  });

  it.each([
    `${CANONICAL}&discordUserId=${ID}`,
    `${CANONICAL}#${ID}`,
    `${CANONICAL}&id=TH18%3AWB%3ASECOND`,
    "https://link.clashofclans.com/en?ref=private&id=TH18:WB:Abc_-123&action=OpenLayout",
    `https://link.clashofclans.com/en/${ID}?action=OpenLayout&id=TH18%3AWB%3AAbc_-123`,
  ])("drops everything but the validated layout ID: %s", (link) => {
    expect(toPublicLayoutLink(link)).toBe(CANONICAL);
  });

  it("preserves a two-letter language path", () => {
    expect(toPublicLayoutLink(CANONICAL.replace("/en?", "/de?"))).toContain(".com/de?");
  });

  it.each([
    CANONICAL.replace("https://", "https://user:secret@"),
    CANONICAL.replace("https://", "http://"),
    CANONICAL.replace("link.clashofclans.com", "link.clashofclans.com.example.com"),
    "https://link.clashofclans.com/en?action=OpenLayout&id=TH18%3AWB%3A%3Cscript%3E",
    "https://link.clashofclans.com/en?action=OpenLayout&id=TH18%3AWB%3Aa%26b%3Dc",
    `https://link.clashofclans.com/en?action=OpenLayout&id=TH18%3AWB%3A${"a".repeat(300)}`,
    "not a link",
    "",
  ])("returns null for %s", (link) => {
    expect(toPublicLayoutLink(link)).toBeNull();
  });
});

describe("toPublicText", () => {
  it.each([
    `<@${ID}>`,
    `<@!${ID}>`,
    `<@&${ID}>`,
    `<#${ID}>`,
    `</layout post:${ID}>`,
    "<t:1700000000:R>",
    ID,
    `\uFF11\uFF12\uFF13\uFF14\uFF15\uFF16\uFF17\uFF18\uFF19\uFF10\uFF11\uFF12\uFF13\uFF14\uFF15`,
    `123456789\u200B012345678`,
    `123456789\u200D012345678`,
    `https://discord.com/channels/${ID}/${ID}/${ID}`,
    "discord.gg/private-invite",
    "dis\u200Bcord.gg/private-invite",
    "dsc.gg/private-invite",
    "https://example.com/page?token=secret",
    "www.example.com",
    "example.com/private/path",
    "someone@example.com",
    "@private_handle",
    "@everyone",
    "#2PP0LCY",
    "#p2ylj8cq",
  ])("removes %j entirely", (value) => {
    expect(toPublicText(value, 1000)).toBeNull();
  });

  it("removes markup while keeping readable text and link labels", () => {
    expect(
      toPublicText(
        '<img src=x onerror="alert(1)">Anti-3 base, see [the guide](https://example.com/g) <:fire:123456789012345678>',
        1000,
      ),
    ).toBe("Anti-3 base, see the guide :fire:");
    expect(toPublicText("a < b > c <<script>>", 1000)).not.toMatch(/[<>]/);
    expect(toPublicText("[click](javascript:alert(1))", 1000)).not.toContain("javascript");
  });

  it("removes a player tag inside a sentence but keeps ordinary hash text", () => {
    expect(toPublicText("Built by #2PP0LCY for CWL", 1000)).toBe("Built by for CWL");
    expect(toPublicText("TH18 #1 base, 2 #3 attacks, #WAR", 1000)).toBe(
      "TH18 #1 base, 2 #3 attacks, #WAR",
    );
  });

  it("keeps ordinary layout notes, line breaks and emoji", () => {
    const note = "TH18 war base v2.5\nExpect 2-star attacks, e.g. 99% 👨‍👩‍👧";
    expect(toPublicText(note, 1000)).toBe(note);
  });

  it("drops control and bidirectional override characters", () => {
    expect(toPublicText("safe\u0000\u202Etext\u0007", 1000)).toBe("safetext");
  });

  it("bounds length without splitting a surrogate pair", () => {
    expect(toPublicText("a".repeat(2000), 100)).toHaveLength(100);
    expect(toPublicText("🔥🔥🔥", 2)).toBe("🔥🔥");
  });
});

describe("toPublicImageUrl", () => {
  it("publishes a plain https image and drops its fragment", () => {
    expect(toPublicImageUrl("https://i.imgur.com/4g893Yt.jpeg#frag")).toBe(
      "https://i.imgur.com/4g893Yt.jpeg",
    );
  });

  it.each([
    "http://i.imgur.com/a.png",
    "javascript:alert(1)",
    "data:image/png;base64,AAAA",
    "https://user:secret@example.com/a.png",
    "https://example.com:8443/a.png",
    "https://example.com/a.png?token=secret",
    `https://cdn.discordapp.com/attachments/${ID}/${ID}/a.png`,
    "https://media.discordapp.net./attachments/1/2/a.png",
    "https://images.discord.media/a.png",
    "https://proxy.example.com/https%3A%2F%2Fcdn.discordapp.com%2Fa.png",
    `https://example.com/u/${ID}/a.png`,
    "https://example.com/someone@example.org.png",
    "https://localhost/a.png",
    "https://intranet/a.png",
    "https://printer.local/a.png",
    "https://127.0.0.1/a.png",
    "https://2130706433/a.png",
    "https://[::1]/a.png",
    `https://example.com/${"a".repeat(600)}.png`,
    "https://example.com/%E0%A4%A.png",
    "not a url",
  ])("returns null for %s", (url) => {
    expect(toPublicImageUrl(url)).toBeNull();
  });
});
