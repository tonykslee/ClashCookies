import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  blacklistClan: { findMany: vi.fn() },
  guildClan: { findMany: vi.fn() },
}));
vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import { clansHeldEverywhere, forgetBlacklistRead, heldClans } from "../src/services/GuildClanHold";
import { usePlatformPolicy } from "../src/services/platformPolicy/activePolicy";
import { initialDocument, parseDocument, type PolicyDocument } from "../src/services/platformPolicy/policyDocument";

const HOME = "100000000000000001";
const A = "200000000000000002";
const B = "300000000000000003";
const BAD = "#2QG2C08UP";
const FINE = "#2RVGJYLC0";

const save = (patch: Partial<PolicyDocument> = {}) =>
  usePlatformPolicy({
    current: () => ({ managed: true, version: 1, document: { ...initialDocument(), ...patch } }),
  } as never);
const blacklist = (...tags: string[]) =>
  prismaMock.blacklistClan.findMany.mockResolvedValue(tags.map((clanTag) => ({ clanTag })));

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-20T12:00:00Z") });
  vi.stubEnv("GUILD_ID", HOME);
  vi.clearAllMocks();
  forgetBlacklistRead();
  blacklist(BAD);
});
afterEach(() => {
  usePlatformPolicy(null);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("which server clans are held", () => {
  it.each([
    ["no policy runs", () => usePlatformPolicy(null)],
    ["nothing was ever saved", () => usePlatformPolicy({ current: () => ({ managed: false }) } as never)],
    ["the policy has never been read", () => usePlatformPolicy({ current: () => null } as never)],
  ])("holds nothing and reads nothing when %s", async (_name, set) => {
    set();
    expect((await heldClans())(A, BAD)).toBe(false);
    expect(await clansHeldEverywhere([BAD])).toEqual(new Set());
    expect(prismaMock.blacklistClan.findMany).not.toHaveBeenCalled();
    expect(prismaMock.guildClan.findMany).not.toHaveBeenCalled();
  });

  it("holds a blacklisted clan in every server but the owner's", async () => {
    save();
    const held = await heldClans();
    expect([held(A, BAD), held(B, BAD), held(HOME, BAD), held(A, FINE)]).toEqual([true, true, false, false]);
  });

  it("lets the owner allow one server's clan, or hold one that is not blacklisted", async () => {
    save({ clanDecisions: { [`${A}:${BAD}`]: "allow", [`${A}:${FINE}`]: "hold", [`${HOME}:${FINE}`]: "hold" } });
    const held = await heldClans();
    expect([held(A, BAD), held(B, BAD), held(A, FINE), held(B, FINE), held(HOME, FINE)])
      .toEqual([false, true, true, false, false]);
  });

  it("holds only what the owner held once automatic holds are off", async () => {
    save({ autoHold: false, clanDecisions: { [`${A}:${FINE}`]: "hold" } });
    const held = await heldClans();
    expect([held(A, BAD), held(A, FINE)]).toEqual([false, true]);
  });

  it("asks the blacklist at most once a minute", async () => {
    save();
    await heldClans();
    blacklist(FINE);
    expect((await heldClans())(A, BAD)).toBe(true);
    vi.advanceTimersByTime(61_000);
    expect((await heldClans())(A, BAD)).toBe(false);
    expect(prismaMock.blacklistClan.findMany).toHaveBeenCalledTimes(2);
  });

  it("keeps the last confirmed blacklist when a read fails, and holds nothing before the first", async () => {
    save();
    prismaMock.blacklistClan.findMany.mockRejectedValue(new Error("down"));
    expect((await heldClans())(A, BAD)).toBe(false);
    blacklist(BAD);
    expect((await heldClans())(A, BAD)).toBe(true);
    vi.advanceTimersByTime(61_000);
    prismaMock.blacklistClan.findMany.mockRejectedValue(new Error("down"));
    expect((await heldClans())(A, BAD)).toBe(true);
  });

  it("counts a clan as held everywhere only when no listing server still runs it", async () => {
    save({ clanDecisions: { [`${B}:${BAD}`]: "allow" } });
    prismaMock.guildClan.findMany.mockResolvedValue([{ guildId: A, clanTag: BAD }, { guildId: B, clanTag: BAD }]);
    expect(await clansHeldEverywhere([BAD])).toEqual(new Set());
    prismaMock.guildClan.findMany.mockResolvedValue([{ guildId: A, clanTag: BAD }]);
    expect(await clansHeldEverywhere([BAD])).toEqual(new Set([BAD]));
  });
});

describe("the stored hold settings", () => {
  const old = { stages: initialDocument().stages, testServers: [], testers: [] };

  it("reads a document saved before holds existed with automatic holds on", () => {
    expect(parseDocument(old)).toMatchObject({ autoHold: true, clanDecisions: {} });
  });

  it.each([
    ["a switch that is not a boolean", { autoHold: "yes" }],
    ["an unknown decision", { clanDecisions: { [`${A}:${BAD}`]: "auto" } }],
    ["a key that is not a server and clan", { clanDecisions: { [BAD]: "hold" } }],
    ["more decisions than the limit", {
      clanDecisions: Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`${A}:#P${i}`, "hold"])),
    }],
  ])("rejects %s", (_name, patch) => {
    expect(parseDocument({ ...old, ...patch })).toBeNull();
  });
});
