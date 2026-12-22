import { expect, it, vi } from "vitest";
import { PlatformGuildAccess } from "../src/services/PlatformGuildAccess";

const owner = "100000000000000001";
const a = "100000000000000002";
const b = "100000000000000003";

it("keeps decisions across restarts and isolates the other server", async () => {
  let value: string | null = null;
  const settings = {
    get: vi.fn(async () => value),
    set: vi.fn(async (_key: string, next: string) => { value = next; }),
  };
  const start = async () => {
    const policy = new PlatformGuildAccess(settings, async work => work(settings as never));
    await policy.refresh();
    return policy;
  };
  const policy = await start();
  expect(await policy.allows(null)).toBe(false);
  expect(await policy.allows(a)).toBe(true);
  expect(await policy.allows(b)).toBe(true);
  expect(settings.get).toHaveBeenCalledTimes(1);
  await policy.control(owner, owner, `ban ${a} reviewed evidence`);
  expect(await policy.allows(a)).toBe(false);
  expect(await policy.allows(b)).toBe(true);
  const restarted = await start();
  expect(await restarted.allows(a)).toBe(false);
  expect(await restarted.control(b, owner, `unban ${a} administrator`)).toBeNull();
  expect(await restarted.control(owner, owner, `inspect ${a}`)).toContain("reviewed evidence");
  await restarted.control(owner, owner, `unban ${a} appeal`);
  expect((await start()).allows(a)).toBe(true);
  expect(JSON.parse(value!)).toMatchObject([
    { actor: owner, guild: a, action: "ban" }, { actor: owner, guild: a, action: "unban" },
  ]);
});

it("fails closed on a corrupt or unavailable setting, then recovers", async () => {
  const settings = {
    get: vi.fn().mockResolvedValueOnce('[{"guild":"bad"}]').mockRejectedValueOnce(new Error()).mockResolvedValue(null),
    set: vi.fn(),
  };
  const policy = new PlatformGuildAccess(settings);
  for (let i = 0; i < 2; i++) {
    await expect(policy.refresh()).rejects.toThrow();
    expect(policy.allows(a)).toBe(false);
  }
  await policy.refresh();
  expect(policy.allows(b)).toBe(true);
  await policy.control(owner, owner, `ban ${a}`);
  await policy.control(owner, owner, "ban 123 fake");
  expect(settings.set).not.toHaveBeenCalled();
});

it("denies cold startup and stale snapshots without polling on events", async () => {
  vi.useFakeTimers();
  const settings = { get: vi.fn().mockResolvedValue(null), set: vi.fn() };
  const policy = new PlatformGuildAccess(settings);
  const stop = policy.start();
  try {
    expect(policy.allows(a)).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(policy.allows(a)).toBe(true);
    expect(policy.allows(b)).toBe(true);
    expect(settings.get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settings.get).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(policy.allows(b)).toBe(false);
  } finally {
    stop();
    vi.useRealTimers();
  }
});
