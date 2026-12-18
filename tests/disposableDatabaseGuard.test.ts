import { describe, expect, it, vi } from "vitest";
import {
  assertDisposableDatabaseUrl,
  DISPOSABLE_DATABASE_MARKER,
  resetDisposableDatabase,
  UnsafeTestDatabaseError,
} from "./helpers/disposableDatabase";

const SECRET = "s3cretpw";
const url = (host: string, database: string, suffix = "") => `postgresql://someuser:${SECRET}@${host}:5432/${database}${suffix}`;
const SAFE = url("127.0.0.1", "heatmapref_regen_test");

function fakeClient(identity: unknown) {
  const execute = vi.fn(async (_query: string) => 0);
  const query = vi.fn(async (_query: string) => {
    if (identity instanceof Error) throw identity;
    return identity;
  });
  return { execute, client: { $transaction: <T,>(work: (tx: any) => Promise<T>) => work({ $queryRawUnsafe: query, $executeRawUnsafe: execute }) } };
}

const identity = (overrides: Record<string, unknown> = {}) => [
  { database: "heatmapref_regen_test", schema: "public", marker: DISPOSABLE_DATABASE_MARKER, ...overrides },
];

async function failureOf(work: () => unknown): Promise<Error> {
  try {
    await work();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a refusal");
}

describe("disposable test database guard", () => {
  it("accepts only the dedicated war-archive reconciliation database name", () => {
    expect(
      assertDisposableDatabaseUrl(
        url("127.0.0.1", "war_archive_reconcile_test"),
        "war_archive_reconcile_test",
      ),
    ).toBe("war_archive_reconcile_test");
    expect(() =>
      assertDisposableDatabaseUrl(url("127.0.0.1", "clashcookies"), "war_archive_reconcile_test"),
    ).toThrow(UnsafeTestDatabaseError);
  });

  it.each([
    ["a remote host", url("db.example.com", "heatmapref_regen_test")],
    ["a private network host", url("10.0.0.5", "heatmapref_regen_test")],
    ["a look-alike host", url("localhost.example.com", "heatmapref_regen_test")],
    ["an application database", url("127.0.0.1", "clashcookies")],
    ["a default database", url("localhost", "postgres")],
    ["a look-alike database", url("localhost", "heatmapref_regen_testing")],
    ["no database", url("localhost", "")],
    ["a host override", url("localhost", "heatmapref_regen_test", "?host=db.example.com")],
    ["a schema override", url("localhost", "heatmapref_regen_test", "?schema=live")],
    ["another protocol", `mysql://someuser:${SECRET}@localhost/heatmapref_regen_test`],
    ["an unparsable value", `not a url ${SECRET}`],
  ])("rejects %s before touching the database, without echoing the URL", async (_label, target) => {
    const { client, execute } = fakeClient(identity());
    const error = await failureOf(() => resetDisposableDatabase(client, target, ["BotSetting"]));
    expect(error).toBeInstanceOf(UnsafeTestDatabaseError);
    const shown = `${error.message}\n${error.stack}`;
    for (const part of [SECRET, "someuser", "example.com", "10.0.0.5"]) expect(shown).not.toContain(part);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ["another database", identity({ database: "clashcookies" })],
    ["another schema", identity({ schema: "live" })],
    ["no marker", identity({ marker: null })],
    ["another comment", identity({ marker: "production" })],
    ["no identity row", []],
    ["a failing identity query", new Error(`connection to ${SAFE} failed`)],
  ])("does not reset when the connection reports %s", async (_label, reported) => {
    const { client, execute } = fakeClient(reported);
    const error = await failureOf(() => resetDisposableDatabase(client, SAFE, ["BotSetting"]));
    expect(error).toBeInstanceOf(UnsafeTestDatabaseError);
    expect(error.message).not.toContain(SECRET);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ["a remote host", url("db.example.com", "autorole_replay")],
    ["an application database", url("127.0.0.1", "clashcookies")],
    ["another suite's database", url("127.0.0.1", "heatmapref_regen_test")],
    ["a schema override", url("127.0.0.1", "autorole_replay", "?schema=live")],
  ])("rejects %s for the autorole replay", async (_label, target) => {
    const { client, execute } = fakeClient(identity({ database: "autorole_replay" }));
    const error = await failureOf(() => resetDisposableDatabase(client, target, ["PlayerLink"], "autorole_replay"));
    expect(error).toBeInstanceOf(UnsafeTestDatabaseError);
    expect(execute).not.toHaveBeenCalled();
  });

  it("requires the autorole replay connection to match the URL and carry the marker", async () => {
    const target = url("127.0.0.1", "autorole_replay");
    for (const reported of [identity(), identity({ database: "autorole_replay", marker: null })]) {
      const { client, execute } = fakeClient(reported);
      const error = await failureOf(() => resetDisposableDatabase(client, target, ["PlayerLink"], "autorole_replay"));
      expect(error).toBeInstanceOf(UnsafeTestDatabaseError);
      expect(execute).not.toHaveBeenCalled();
    }
    const { client, execute } = fakeClient(identity({ database: "autorole_replay" }));
    await resetDisposableDatabase(client, target, ["PlayerLink"], "autorole_replay");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("resets only schema-qualified tables of a verified disposable database", async () => {
    const { client, execute } = fakeClient(identity());
    await resetDisposableDatabase(client, SAFE, ["BotSetting", "TrackedMessage"]);
    expect(execute.mock.calls).toEqual([['TRUNCATE TABLE "public"."BotSetting", "public"."TrackedMessage" CASCADE']]);
    expect(assertDisposableDatabaseUrl(url("[::1]", "heatmapref_regen_test_ci2"))).toBe("heatmapref_regen_test_ci2");
  });
});
