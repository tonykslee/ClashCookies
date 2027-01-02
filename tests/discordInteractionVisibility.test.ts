import { MessageFlags } from "discord.js";
import { describe, expect, it } from "vitest";
import { interactionFollowupIsEphemeral } from "../src/helper/discordInteractionVisibility";

describe("Discord interaction followup visibility", () => {
  it("keeps a component followup private when its source message is ephemeral and interaction.ephemeral is null", () => {
    expect(interactionFollowupIsEphemeral({
      ephemeral: null,
      message: { flags: { has: (flag) => flag === MessageFlags.Ephemeral } },
    })).toBe(true);
  });

  it("preserves public source visibility for a public component interaction", () => {
    expect(interactionFollowupIsEphemeral({
      ephemeral: null,
      message: { flags: { has: () => false } },
    })).toBe(false);
  });

  it("keeps an interaction private when visibility is unavailable", () => {
    expect(interactionFollowupIsEphemeral({ ephemeral: null })).toBe(true);
    expect(interactionFollowupIsEphemeral({ ephemeral: true })).toBe(true);
    expect(interactionFollowupIsEphemeral({ ephemeral: false })).toBe(false);
  });

  it("trusts a reply the component deferred itself over the public message it came from", () => {
    expect(interactionFollowupIsEphemeral({ ephemeral: true, message: { flags: { has: () => false } } })).toBe(true);
  });
});
