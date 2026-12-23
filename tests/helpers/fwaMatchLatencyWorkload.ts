/**
 * Stubbed dependencies for the /fwa match latency benchmark. Every latency is an
 * ASSUMPTION on a fake clock: results compare code paths and are not production
 * measurements.
 */
export const ASSUMED_LATENCY_MS = { db: 3, coc: 150, points: 600, discord: 100, sheet: 500 };

export type WorkloadState = {
  clans: number;
  war: "inWar" | "notInWar";
  storedSyncRows: boolean;
  storedMatchType: "FWA" | null;
};

export type ExternalCall = { kind: string; key: string; start: number; end: number };

export const calls: ExternalCall[] = [];
export const state: WorkloadState = {
  clans: 8,
  war: "inWar",
  storedSyncRows: false,
  storedMatchType: null,
};

export function io<T>(kind: string, key: string, value: T, ms: number): Promise<T> {
  const call = { kind, key, start: Date.now(), end: 0 };
  calls.push(call);
  return new Promise((resolve) =>
    setTimeout(() => {
      call.end = Date.now();
      resolve(value);
    }, ms),
  );
}

const LETTERS = "ABCDEFGHJKLM";
export const clanTag = (i: number) => `2PP${LETTERS[i]}`;
export const opponentTag = (i: number) => `8QQ${LETTERS[i]}`;
const indexOfTag = (tag: string) => LETTERS.indexOf(tag.replace("#", "").slice(3));
const cocTime = (date: Date) => date.toISOString().replace(/[-:]/g, "");

function warTimes() {
  const start = new Date("2026-04-01T23:00:00.000Z");
  return {
    start,
    prep: new Date(start.getTime() - 23 * 3600_000),
    end: new Date(start.getTime() + 24 * 3600_000),
  };
}

function currentWarRow(i: number) {
  const { start, prep, end } = warTimes();
  return {
    clanTag: `#${clanTag(i)}`,
    guildId: "g1",
    warId: 1000 + i,
    startTime: start,
    prepStartTime: prep,
    endTime: end,
    opponentTag: `#${opponentTag(i)}`,
    opponentName: "Opp",
    clanName: "Clan",
    state: state.war,
    channelId: "",
    notify: false,
    pingRole: false,
    notifyRole: null,
    matchType: state.storedMatchType,
    inferredMatchType: state.storedMatchType === null,
    outcome: state.storedMatchType ? "WIN" : null,
    fwaPoints: 100,
    opponentFwaPoints: 98,
    updatedAt: new Date(),
  };
}

function syncRow(i: number) {
  const { start } = warTimes();
  return {
    clanTag: `#${clanTag(i)}`,
    guildId: "g1",
    warId: String(1000 + i),
    warStartTime: start,
    syncNum: 102,
    lastKnownSyncNumber: 102,
    lastKnownMatchType: state.storedMatchType,
    lastKnownOutcome: "WIN",
    opponentTag: `#${opponentTag(i)}`,
    clanPoints: 100,
    opponentPoints: 98,
    isFwa: true,
    needsValidation: false,
    lastSuccessfulPointsApiFetchAt: new Date(),
    syncFetchedAt: new Date(),
    confirmedByClanMail: false,
  };
}

function answer(model: string, method: string, args: unknown): unknown {
  const rows = Array.from({ length: state.clans }, (_, i) => i);
  const wanted = JSON.stringify((args as { where?: unknown })?.where ?? {}).match(/2PP[A-M]/);
  if (model === "trackedClan") {
    const clans = rows.map((i) => ({
      tag: `#${clanTag(i)}`,
      name: `Clan ${LETTERS[i]}`,
      shortName: LETTERS[i],
      mailChannelId: "m1",
    }));
    if (method === "findMany") return clans;
    return wanted ? (clans[indexOfTag(wanted[0])] ?? null) : null;
  }
  if (model === "currentWar") {
    if (method === "findMany") return rows.map(currentWarRow);
    if (method === "updateMany") return { count: 1 };
    if (method === "createMany") return { count: 0 };
    return wanted ? currentWarRow(indexOfTag(wanted[0])) : null;
  }
  if (model === "clanPointsSync" && state.storedSyncRows) {
    if (method === "findMany") return rows.map(syncRow);
    return wanted ? syncRow(indexOfTag(wanted[0])) : null;
  }
  if (model === "warMailLifecycle" && method.startsWith("find")) {
    return { status: "POSTED", channelId: "c1", messageId: "msg1", warId: 1000 };
  }
  if (method === "findMany") return [];
  if (method === "count") return 0;
  if (method.endsWith("Many")) return { count: 0 };
  if (method === "upsert" || method === "create" || method === "update") return {};
  return null;
}

/** A Prisma stand-in that answers any model call after the assumed DB latency. */
export function createPrismaStub(): any {
  const root: any = new Proxy(
    {},
    {
      get(_target, model: string) {
        if (model === "then") return undefined;
        if (model === "$transaction") {
          return async (input: any) =>
            typeof input === "function" ? input(root) : Promise.all(input);
        }
        if (model.startsWith("$")) {
          return () => io("db", model, [], ASSUMED_LATENCY_MS.db);
        }
        return new Proxy(
          {},
          {
            get: (_model, method: string) => (args: unknown) =>
              io("db", `${model}.${method}`, answer(model, method, args), ASSUMED_LATENCY_MS.db),
          },
        );
      },
    },
  );
  return root;
}

type Enqueue = <T>(task: {
  operation: string;
  priority: "interactive";
  source: string;
  run: () => Promise<T>;
}) => Promise<T>;

/** CoC stub behind the real serial request queue. */
export function createCocServiceStub(enqueue: Enqueue) {
  const request = <T>(operation: string, tag: string, value: T) =>
    enqueue({
      operation,
      priority: "interactive",
      source: "fwa-match-benchmark",
      run: () => io("coc", `${operation} ${tag}`, value, ASSUMED_LATENCY_MS.coc),
    });
  return {
    getCurrentWar: (tag: string) => {
      const i = indexOfTag(tag);
      const { start, prep, end } = warTimes();
      return request(
        "getCurrentWar",
        tag,
        state.war === "notInWar"
          ? { state: "notInWar" }
          : {
              state: state.war,
              preparationStartTime: cocTime(prep),
              startTime: cocTime(start),
              endTime: cocTime(end),
              teamSize: 50,
              clan: { tag: `#${clanTag(i)}`, name: "Clan", stars: 10, attacks: 5 },
              opponent: { tag: `#${opponentTag(i)}`, name: "Opp", stars: 9 },
            },
      );
    },
    getClan: (tag: string) =>
      request("getClan", tag, { tag, members: Array.from({ length: 48 }, () => ({})) }),
  };
}

export const discordClientStub = {
  channels: {
    fetch: () =>
      Promise.resolve({
        isTextBased: () => true,
        messages: {
          fetch: () => io("discord", "messages.fetch", { id: "msg1" }, ASSUMED_LATENCY_MS.discord),
        },
      }),
  },
};

/** A points page that is current for the matchup. */
export function pointsPage(url: string) {
  const tag = decodeURIComponent(url).split("tag=")[1]?.replace("#", "") ?? "";
  const i = indexOfTag(tag);
  const balance = tag === clanTag(i) ? 100 : 98;
  return {
    status: 200,
    data: `<main>Sync #102 Primary (${clanTag(i)}) vs. Opponent (${opponentTag(i)}) (100 > 98) Point Balance: ${balance} Active FWA: Yes</main>`,
  };
}

/** Wall time during which at least one call of this kind was outstanding. */
export function busyMs(kind: string): number {
  let total = 0;
  let coveredTo = 0;
  for (const call of calls.filter((c) => c.kind === kind).sort((a, b) => a.start - b.start)) {
    total += Math.max(0, call.end - Math.max(call.start, coveredTo));
    coveredTo = Math.max(coveredTo, call.end);
  }
  return total;
}

export function maxInFlight(kind: string): number {
  const list = calls.filter((c) => c.kind === kind);
  return list.reduce(
    (max, call) =>
      Math.max(max, list.filter((o) => o.start <= call.start && call.start < o.end).length),
    0,
  );
}
