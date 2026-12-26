import { describe, expect, it, vi } from "vitest";
import { DUSKIT_EMOJI_ID, DUSKIT_EMOJI_MARKUP, DUSKIT_EMOJI_NAME, formatDuskits, getDuskitsEmoji } from "../src/helper/duskitsDisplay";

describe("Duskit amount display", () => {
  it("uses the exact custom emoji when the current guild has it cached", () => {
    const guild = { emojis: { cache: { get: vi.fn(() => ({ id: DUSKIT_EMOJI_ID, name: DUSKIT_EMOJI_NAME, available: true })) } } };

    expect(getDuskitsEmoji(guild as never)).toBe(DUSKIT_EMOJI_MARKUP);
    expect(formatDuskits(125, getDuskitsEmoji(guild as never))).toBe(`125 ${DUSKIT_EMOJI_MARKUP}`);
  });

  it("falls back to readable currency text when the guild does not have the emoji", () => {
    const guild = { emojis: { cache: { get: vi.fn(() => undefined) } } };

    expect(formatDuskits(-20, getDuskitsEmoji(guild as never))).toBe("-20 Duskits");
  });

  it("does not accept a different cached emoji with the same id", () => {
    const guild = { emojis: { cache: { get: vi.fn(() => ({ id: DUSKIT_EMOJI_ID, name: "other" })) } } };

    expect(getDuskitsEmoji(guild as never)).toBeNull();
  });

  it("falls back for an unavailable emoji or one restricted to roles", () => {
    const unavailableGuild = { emojis: { cache: { get: vi.fn(() => ({ id: DUSKIT_EMOJI_ID, name: DUSKIT_EMOJI_NAME, available: false, roles: { cache: { size: 0 } } })) } } };
    const restrictedGuild = { emojis: { cache: { get: vi.fn(() => ({ id: DUSKIT_EMOJI_ID, name: DUSKIT_EMOJI_NAME, available: true, roles: { cache: { size: 1 } } })) } } };

    expect(getDuskitsEmoji(unavailableGuild as never)).toBeNull();
    expect(getDuskitsEmoji({ emojis: { cache: { get: vi.fn(() => ({ name: DUSKIT_EMOJI_NAME, available: null })) } } } as never)).toBeNull();
    expect(getDuskitsEmoji(restrictedGuild as never)).toBeNull();
    expect(formatDuskits(100, getDuskitsEmoji(unavailableGuild as never))).toBe("100 Duskits");
  });
});
