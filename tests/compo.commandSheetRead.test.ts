import { beforeEach, describe, expect, it, vi } from "vitest";
import { Compo } from "../src/commands/Compo";
import { CompoAdviceService } from "../src/services/CompoAdviceService";
import { GoogleSheetsService } from "../src/services/GoogleSheetsService";
import { readyAdvice } from "./helpers/compoAdviceResultFixture";

function makeInteraction(params: {
  subcommand: "advice";
  tag?: string;
  mode?: string | null;
}) {
  const interaction: any = {
    commandName: "compo",
    guildId: "guild-1",
    user: { id: "user-1" },
    deferred: false,
    replied: false,
    deferReply: vi.fn(async () => {
      interaction.deferred = true;
    }),
    editReply: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
    options: {
      getSubcommand: vi.fn(() => params.subcommand),
      getString: vi.fn((name: string) => {
        if (name === "tag") return params.tag ?? null;
        if (name === "mode") return params.mode ?? null;
        return null;
      }),
    },
  };
  return interaction;
}

function getComponentCustomIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const rows = Array.isArray((payload as { components?: unknown[] }).components)
    ? ((payload as { components: unknown[] }).components as unknown[])
    : [];
  return rows.flatMap((row) => {
    const normalized =
      row && typeof (row as { toJSON?: () => unknown }).toJSON === "function"
        ? (row as { toJSON: () => unknown }).toJSON()
        : row;
    if (!normalized || typeof normalized !== "object") return [];
    const components = Array.isArray((normalized as { components?: unknown[] }).components)
      ? ((normalized as { components: unknown[] }).components as unknown[])
      : [];
    return components
      .map((component) =>
        String(
          (component as { custom_id?: unknown; customId?: unknown }).custom_id ??
            (component as { custom_id?: unknown; customId?: unknown }).customId ??
            "",
        ),
      )
      .filter((value) => value.length > 0);
  });
}

describe("/compo advice command", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("uses the DB-backed advice service and renders an embed without sheet access", async () => {
    const readAdviceSpy = vi
      .spyOn(CompoAdviceService.prototype, "readAdvice")
      .mockResolvedValue(readyAdvice({ clanName: "Alpha Clan-actual" }));
    const getCompoLinkedSheetSpy = vi.spyOn(
      GoogleSheetsService.prototype,
      "getCompoLinkedSheet",
    );
    const readCompoLinkedValuesSpy = vi.spyOn(
      GoogleSheetsService.prototype,
      "readCompoLinkedValues",
    );

    const interaction = makeInteraction({
      subcommand: "advice",
      tag: "#LQQ99UV8",
    });
    await Compo.run({} as any, interaction as any, {} as any);

    expect(interaction.deferReply).toHaveBeenCalledTimes(1);
    expect(readAdviceSpy).toHaveBeenCalledWith({
      guildId: "guild-1",
      targetTag: "LQQ99UV8",
      mode: "actual",
    });
    expect(getCompoLinkedSheetSpy).not.toHaveBeenCalled();
    expect(readCompoLinkedValuesSpy).not.toHaveBeenCalled();

    const payload = interaction.editReply.mock.calls.at(-1)?.[0];
    expect(String(payload?.content ?? "")).toBe("RAW Data last refreshed: <t:1709900000:F>");
    expect(Array.isArray(payload?.embeds)).toBe(true);
    const embed = payload?.embeds?.[0]?.data ?? {};
    expect(String(embed?.title ?? "")).toBe("Alpha Clan (#AAA111) - ACTUAL");
    expect((embed?.fields ?? []).map((field: { name?: unknown }) => String(field.name ?? ""))).toEqual([
      "Composition health",
      "Composition",
      "Advice unavailable",
      "Check before acting",
    ]);
    expect(JSON.stringify(embed?.fields ?? [])).toContain(
      "[FWA Stats](https://fwastats.com/Clan/AAA111/Weight)",
    );
    expect(embed?.footer).toBeUndefined();
    expect(getComponentCustomIds(payload)).toEqual([
      "compo-refresh:advice:user-1:actual:auto:LQQ99UV8:0:0",
      "compo-refresh:advice-details:user-1:actual:LQQ99UV8:0",
      "compo-refresh:advice-clan:user-1:actual:AAA111:auto:0:0",
    ]);
  });

  it("renders WAR advice with only a refresh button", async () => {
    vi.spyOn(CompoAdviceService.prototype, "readAdvice").mockResolvedValue(
      readyAdvice({ mode: "war", clanName: "Alpha Clan-war" }),
    );

    const interaction = makeInteraction({
      subcommand: "advice",
      tag: "#LQQ99UV8",
      mode: "war",
    });
    await Compo.run({} as any, interaction as any, {} as any);

    const payload = interaction.editReply.mock.calls.at(-1)?.[0];
    expect(String(payload?.content ?? "")).toBe("RAW Data last refreshed: <t:1709900000:F>");
    expect(getComponentCustomIds(payload)).toEqual([
      "compo-refresh:advice:user-1:war:LQQ99UV8",
      "compo-refresh:advice-details:user-1:war:LQQ99UV8:0",
      "compo-refresh:advice-clan:user-1:war:AAA111",
    ]);
  });

  it("renders empty advice with refresh content below the embed and no footer note", async () => {
    vi.spyOn(CompoAdviceService.prototype, "readAdvice").mockResolvedValue({
      kind: "empty",
      mode: "actual",
      selectedView: "auto",
      trackedClanTags: ["#AAA111"],
      trackedClanChoices: [{ tag: "#AAA111", name: "Alpha Clan-actual" }],
      clanTag: null,
      clanName: null,
      message: "No tracked clan matched tag `#LQQ99UV8`.",
      refreshLine: "RAW Data last refreshed: <t:1709900000:F>",
    });

    const interaction = makeInteraction({
      subcommand: "advice",
      tag: "#LQQ99UV8",
    });
    await Compo.run({} as any, interaction as any, {} as any);

    expect(interaction.deferReply).toHaveBeenCalledTimes(1);
    const payload = interaction.editReply.mock.calls.at(-1)?.[0];
    expect(String(payload?.content ?? "")).toBe("RAW Data last refreshed: <t:1709900000:F>");
    expect(String(payload?.embeds?.[0]?.data?.description ?? "")).toContain(
      "No tracked clan matched tag `#LQQ99UV8`.",
    );
    expect(payload?.embeds?.[0]?.data?.footer).toBeUndefined();
  });
});
