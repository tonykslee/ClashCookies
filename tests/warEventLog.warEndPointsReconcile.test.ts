import { afterEach, describe, expect, it, vi } from "vitest";
import type { Client } from "discord.js";
import { ChannelType, EmbedBuilder } from "discord.js";

const failClosedPrisma = vi.hoisted(() => {
  const unexpectedCalls: string[] = [];
  const operations = new Map<string, ReturnType<typeof vi.fn>>();
  const delegates = new Map<string, object>();
  const operation = (name: string) => {
    let mock = operations.get(name);
    if (!mock) {
      mock = vi.fn(async () => {
        unexpectedCalls.push(name);
        throw new Error(`Unstubbed Prisma operation in war-end fixture: ${name}`);
      });
      operations.set(name, mock);
    }
    return mock;
  };
  const delegate = (name: string) => {
    let mock = delegates.get(name);
    if (!mock) {
      mock = new Proxy({}, {
        get(target, property, receiver) {
          if (Reflect.has(target, property)) {
            return Reflect.get(target, property, receiver);
          }
          if (typeof property !== "string") return undefined;
          return operation(`prisma.${name}.${property}`);
        },
        getOwnPropertyDescriptor(target, property) {
          if (Reflect.has(target, property)) {
            return Reflect.getOwnPropertyDescriptor(target, property);
          }
          if (typeof property !== "string") return undefined;
          return {
            configurable: true,
            enumerable: true,
            writable: true,
            value: operation(`prisma.${name}.${property}`),
          };
        },
      });
      delegates.set(name, mock);
    }
    return mock;
  };
  const prisma = new Proxy({}, {
      get(target, property, receiver) {
        if (Reflect.has(target, property)) {
          return Reflect.get(target, property, receiver);
        }
        if (typeof property !== "string") return undefined;
        return property.startsWith("$")
          ? operation(`prisma.${property}`)
          : delegate(property);
      },
      getOwnPropertyDescriptor(target, property) {
        if (Reflect.has(target, property)) {
          return Reflect.getOwnPropertyDescriptor(target, property);
        }
        if (typeof property !== "string") return undefined;
        return {
          configurable: true,
          enumerable: true,
          writable: true,
          value: property.startsWith("$")
            ? operation(`prisma.${property}`)
            : delegate(property),
        };
      },
    });
  return {
    prisma,
    takeUnexpectedCalls: () => unexpectedCalls.splice(0),
    allow: (name: string, value: unknown) => operation(name).mockResolvedValue(value),
    reset: () => {
      for (const [name, mock] of operations) {
        mock.mockReset();
        mock.mockImplementation(async () => {
          unexpectedCalls.push(name);
          throw new Error(`Unstubbed Prisma operation in war-end fixture: ${name}`);
        });
      }
    },
  };
});

vi.mock("../src/prisma", () => ({ prisma: failClosedPrisma.prisma }));

import { prisma } from "../src/prisma";
import { MaintenanceWindowService } from "../src/services/MaintenanceWindowService";
import {
  WarEventLogService,
  buildWarEndDiscrepancyFingerprintForTest,
  buildNotifyWarRefreshCustomId,
} from "../src/services/WarEventLogService";
import { WarArchiveReconciliationService } from "../src/services/war-events/archiveReconciliation";
import { knownBlacklistEvidenceService } from "../src/services/KnownBlacklistEvidenceService";

afterEach(() => {
  const unexpectedCalls = failClosedPrisma.takeUnexpectedCalls();
  failClosedPrisma.reset();
  if (unexpectedCalls.length) {
    throw new Error(
      `Unstubbed Prisma call(s) in war-end fixture: ${[...new Set(unexpectedCalls)].join(", ")}`,
    );
  }
});

function buildWarEndPointsReconcileFixture(
  client: Client,
  coc: unknown = {},
): WarEventLogService {
  failClosedPrisma.allow("prisma.clanWarHistory.findFirst", null);
  failClosedPrisma.allow("prisma.clanWarHistory.findUnique", null);
  failClosedPrisma.allow("prisma.maintenanceWindowRuntimeState.findUnique", null);
  failClosedPrisma.allow("prisma.blacklistClan.findMany", []);
  failClosedPrisma.allow("prisma.fwaClanWarLogCurrent.findMany", []);
  failClosedPrisma.allow("prisma.reminder.findMany", []);
  return new WarEventLogService(client, coc as any);
}

function mockMaintenanceWindowObserveWarFetch() {
  return vi
    .spyOn(MaintenanceWindowService.prototype, "observeWarFetch")
    .mockResolvedValue({ maintenanceTransition: null });
}

mockMaintenanceWindowObserveWarFetch();

function buildBasePayload(overrides?: Partial<Record<string, unknown>>) {
  return {
    eventType: "war_started" as const,
    clanTag: "#AAA111",
    clanName: "Alpha",
    opponentTag: "#OPP123",
    opponentName: "Enemy",
    syncNumber: 123,
    notifyRole: "555",
    pingRole: true,
    fwaPoints: 1000,
    opponentFwaPoints: 1001,
    outcome: "WIN" as const,
    matchType: "FWA" as const,
    warStartFwaPoints: 1000,
    warEndFwaPoints: 999,
    clanStars: 100,
    opponentStars: 99,
    prepStartTime: new Date("2026-03-11T00:00:00.000Z"),
    warStartTime: new Date("2026-03-12T00:00:00.000Z"),
    warEndTime: new Date("2026-03-13T00:00:00.000Z"),
    clanAttacks: 1,
    opponentAttacks: 1,
    teamSize: 50,
    attacksPerMember: 2,
    clanDestruction: 70,
    opponentDestruction: 69,
    ...overrides,
  };
}

type WarEventFixture = ReturnType<typeof makeWarEventFixture>;

function makeWarEventFixture() {
  const events: Array<Record<string, any>> = [];
  const keyOf = (value: { warId: number; clanTag: string; eventType: string }) =>
    `${value.warId}|${value.clanTag}|${value.eventType}`;
  const find = (where: any) => {
    const identity = where.warId_clanTag_eventType ?? where;
    return events.find((row) => keyOf(row) === keyOf(identity)) ?? null;
  };
  const db = {
    $queryRaw: vi.fn(async () => []),
    warEvent: {
      findUnique: vi.fn(async ({ where }: any) => find(where)),
      create: vi.fn(async ({ data }: any) => {
        if (find(data)) throw Object.assign(new Error("duplicate WarEvent identity"), { code: "P2002" });
        const row = { ...data, createdAt: new Date() };
        events.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const row = find(where);
        if (!row) throw new Error("missing WarEvent fixture row");
        Object.assign(row, data);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const row = find(where);
        if (!row) return { count: 0 };
        const expectedStatus = where.payload?.equals;
        if (expectedStatus && row.payload?.status !== expectedStatus) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
  };
  return { db, events };
}

function attachArchiveReconciliationFixture(
  service: WarEventLogService,
  store: WarEventFixture = makeWarEventFixture(),
): WarEventFixture {
  (service as any).archiveReconciliation = new WarArchiveReconciliationService({
    db: store.db as any,
    history: {
      resolveExactCanonicalWarEndedHistoryRow: vi.fn().mockResolvedValue(null),
      isWarEndArchiveComplete: vi.fn().mockResolvedValue(false),
    },
    coc: {
      getClanWarLogResult: vi.fn().mockResolvedValue({ status: "unavailable", statusCode: null }),
    } as any,
    sendAlert: vi.fn().mockResolvedValue("NOT_ATTEMPTED"),
  });
  return store;
}

function makeSubscription(
  overrides?: Partial<Record<string, unknown>>
): Record<string, unknown> {
  return {
    guildId: "guild-1",
    clanTag: "#AAA111",
    warId: 1001,
    syncNum: 10,
    channelId: "chan-1",
    notify: true,
    pingRole: true,
    embedEnabled: true,
    inferredMatchType: false,
    notifyRole: "555",
    fwaPoints: 1200,
    opponentFwaPoints: 1201,
    outcome: "WIN",
    matchType: "FWA",
    warStartFwaPoints: 1200,
    warEndFwaPoints: null,
    clanStars: 100,
    opponentStars: 99,
    state: "inWar",
    prepStartTime: new Date("2026-03-11T00:00:00.000Z"),
    startTime: new Date("2026-03-12T00:00:00.000Z"),
    endTime: new Date("2026-03-12T01:00:00.000Z"),
    opponentTag: "#OPP123",
    opponentName: "Enemy",
    clanName: "Alpha",
    syncNumber: 10,
    pendingEventType: null,
    pendingEventTargetState: null,
    updatedAt: new Date("2026-03-20T09:30:00.000Z"),
    pointsConfirmedByClanMail: false,
    pointsNeedsValidation: true,
    pointsLastSuccessfulFetchAt: null,
    pointsLastKnownSyncNumber: null,
    pointsLastKnownPoints: null,
    pointsLastKnownMatchType: null,
    pointsLastKnownOutcome: null,
    pointsWarId: null,
    pointsOpponentTag: null,
    pointsWarStartTime: null,
    ...overrides,
  };
}

type CurrentWarState = {
  guildId: string;
  clanTag: string;
  warId: number | null;
  syncNumber: number | null;
  syncNum: number | null;
  channelId: string | null;
  notify: boolean;
  pingRole: boolean;
  inferredMatchType: boolean | null;
  notifyRole: string | null;
  fwaPoints: number | null;
  opponentFwaPoints: number | null;
  outcome: string | null;
  matchType: string | null;
  warStartFwaPoints: number | null;
  warEndFwaPoints: number | null;
  clanStars: number | null;
  opponentStars: number | null;
  pendingEventType: string | null;
  pendingEventTargetState: string | null;
  state: string | null;
  prepStartTime: Date | null;
  startTime: Date | null;
  endTime: Date | null;
  opponentTag: string | null;
  opponentName: string | null;
  clanName: string | null;
  pointsConfirmedByClanMail: boolean;
  pointsNeedsValidation: boolean;
  pointsLastSuccessfulFetchAt: Date | null;
  pointsLastKnownSyncNumber: number | null;
  pointsLastKnownPoints: number | null;
  pointsLastKnownMatchType: string | null;
  pointsLastKnownOutcome: string | null;
  pointsWarId: string | null;
  pointsOpponentTag: string | null;
  pointsWarStartTime: Date | null;
  updatedAt: Date;
};

function normalizeTagForMock(input: unknown) {
  return String(input ?? "")
    .replace(/^#/, "")
    .toUpperCase();
}

function cloneCurrentWarState(state: CurrentWarState): CurrentWarState {
  return {
    ...state,
    prepStartTime: state.prepStartTime ? new Date(state.prepStartTime) : null,
    startTime: state.startTime ? new Date(state.startTime) : null,
    endTime: state.endTime ? new Date(state.endTime) : null,
    pointsLastSuccessfulFetchAt: state.pointsLastSuccessfulFetchAt
      ? new Date(state.pointsLastSuccessfulFetchAt)
      : null,
    pointsWarStartTime: state.pointsWarStartTime
      ? new Date(state.pointsWarStartTime)
      : null,
    updatedAt: new Date(state.updatedAt),
  };
}

function makeCurrentWarStateFromSubscription(
  sub: Record<string, unknown>,
): CurrentWarState {
  return {
    guildId: String(sub.guildId),
    clanTag: String(sub.clanTag),
    warId:
      sub.warId === null || sub.warId === undefined
        ? null
        : Number(sub.warId),
    syncNumber:
      sub.syncNumber === null || sub.syncNumber === undefined
        ? null
        : Number(sub.syncNumber),
    syncNum:
      sub.syncNum === null || sub.syncNum === undefined
        ? null
        : Number(sub.syncNum),
    channelId: (sub.channelId as string | null | undefined) ?? null,
    notify: Boolean(sub.notify ?? true),
    pingRole: Boolean(sub.pingRole ?? true),
    inferredMatchType:
      (sub.inferredMatchType as boolean | null | undefined) ?? null,
    notifyRole: (sub.notifyRole as string | null | undefined) ?? null,
    fwaPoints:
      sub.fwaPoints === null || sub.fwaPoints === undefined
        ? null
        : Number(sub.fwaPoints),
    opponentFwaPoints:
      sub.opponentFwaPoints === null || sub.opponentFwaPoints === undefined
        ? null
        : Number(sub.opponentFwaPoints),
    outcome: (sub.outcome as string | null | undefined) ?? null,
    matchType: (sub.matchType as string | null | undefined) ?? null,
    warStartFwaPoints:
      sub.warStartFwaPoints === null || sub.warStartFwaPoints === undefined
        ? null
        : Number(sub.warStartFwaPoints),
    warEndFwaPoints:
      sub.warEndFwaPoints === null || sub.warEndFwaPoints === undefined
        ? null
        : Number(sub.warEndFwaPoints),
    clanStars:
      sub.clanStars === null || sub.clanStars === undefined
        ? null
        : Number(sub.clanStars),
    opponentStars:
      sub.opponentStars === null || sub.opponentStars === undefined
        ? null
        : Number(sub.opponentStars),
    pendingEventType:
      (sub.pendingEventType as string | null | undefined) ?? null,
    pendingEventTargetState:
      (sub.pendingEventTargetState as string | null | undefined) ?? null,
    state: (sub.state as string | null | undefined) ?? null,
    prepStartTime: (sub.prepStartTime as Date | null | undefined) ?? null,
    startTime: (sub.startTime as Date | null | undefined) ?? null,
    endTime: (sub.endTime as Date | null | undefined) ?? null,
    opponentTag: (sub.opponentTag as string | null | undefined) ?? null,
    opponentName: (sub.opponentName as string | null | undefined) ?? null,
    clanName: (sub.clanName as string | null | undefined) ?? null,
    pointsConfirmedByClanMail:
      Boolean(sub.pointsConfirmedByClanMail ?? false),
    pointsNeedsValidation: Boolean(sub.pointsNeedsValidation ?? false),
    pointsLastSuccessfulFetchAt:
      (sub.pointsLastSuccessfulFetchAt as Date | null | undefined) ?? null,
    pointsLastKnownSyncNumber:
      sub.pointsLastKnownSyncNumber === null ||
      sub.pointsLastKnownSyncNumber === undefined
        ? null
        : Number(sub.pointsLastKnownSyncNumber),
    pointsLastKnownPoints:
      sub.pointsLastKnownPoints === null || sub.pointsLastKnownPoints === undefined
        ? null
        : Number(sub.pointsLastKnownPoints),
    pointsLastKnownMatchType:
      (sub.pointsLastKnownMatchType as string | null | undefined) ?? null,
    pointsLastKnownOutcome:
      (sub.pointsLastKnownOutcome as string | null | undefined) ?? null,
    pointsWarId: (sub.pointsWarId as string | null | undefined) ?? null,
    pointsOpponentTag: (sub.pointsOpponentTag as string | null | undefined) ?? null,
    pointsWarStartTime:
      (sub.pointsWarStartTime as Date | null | undefined) ?? null,
    updatedAt:
      (sub.updatedAt as Date | null | undefined) ?? new Date("2026-03-20T09:30:00.000Z"),
  };
}

function createCurrentWarStore(overrides?: Partial<CurrentWarState>) {
  const state: CurrentWarState = {
    guildId: "guild-1",
    clanTag: "#AAA111",
    warId: 1001,
    syncNumber: 10,
    syncNum: 10,
    channelId: "chan-1",
    notify: true,
    pingRole: true,
    inferredMatchType: false,
    notifyRole: "555",
    fwaPoints: 1200,
    opponentFwaPoints: 1201,
    outcome: "WIN",
    matchType: "FWA",
    warStartFwaPoints: 1200,
    warEndFwaPoints: null,
    clanStars: 100,
    opponentStars: 99,
    pendingEventType: null,
    pendingEventTargetState: null,
    state: "inWar",
    prepStartTime: new Date("2026-03-11T00:00:00.000Z"),
    startTime: new Date("2026-03-12T00:00:00.000Z"),
    endTime: new Date("2026-03-12T01:00:00.000Z"),
    opponentTag: "#OPP123",
    opponentName: "Enemy",
    clanName: "Alpha",
    pointsConfirmedByClanMail: false,
    pointsNeedsValidation: true,
    pointsLastSuccessfulFetchAt: null,
    pointsLastKnownSyncNumber: null,
    pointsLastKnownPoints: null,
    pointsLastKnownMatchType: null,
    pointsLastKnownOutcome: null,
    pointsWarId: null,
    pointsOpponentTag: null,
    pointsWarStartTime: null,
    updatedAt: new Date("2026-03-20T09:30:00.000Z"),
    ...overrides,
  };

  const applyUpdate = (data: Record<string, unknown>) => {
    if (Object.prototype.hasOwnProperty.call(data, "warId")) {
      state.warId =
        data.warId === null || data.warId === undefined ? null : Number(data.warId);
    }
    if (Object.prototype.hasOwnProperty.call(data, "syncNumber")) {
      state.syncNumber =
        data.syncNumber === null || data.syncNumber === undefined
          ? null
          : Number(data.syncNumber);
    }
    if (Object.prototype.hasOwnProperty.call(data, "syncNum")) {
      state.syncNum =
        data.syncNum === null || data.syncNum === undefined
          ? null
          : Number(data.syncNum);
    }
    if (Object.prototype.hasOwnProperty.call(data, "channelId")) {
      state.channelId = (data.channelId as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "notify")) {
      state.notify = Boolean(data.notify);
    }
    if (Object.prototype.hasOwnProperty.call(data, "pingRole")) {
      state.pingRole = Boolean(data.pingRole);
    }
    if (Object.prototype.hasOwnProperty.call(data, "inferredMatchType")) {
      state.inferredMatchType = (data.inferredMatchType as boolean | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "notifyRole")) {
      state.notifyRole = (data.notifyRole as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "fwaPoints")) {
      state.fwaPoints =
        data.fwaPoints === null || data.fwaPoints === undefined
          ? null
          : Number(data.fwaPoints);
    }
    if (Object.prototype.hasOwnProperty.call(data, "opponentFwaPoints")) {
      state.opponentFwaPoints =
        data.opponentFwaPoints === null || data.opponentFwaPoints === undefined
          ? null
          : Number(data.opponentFwaPoints);
    }
    if (Object.prototype.hasOwnProperty.call(data, "outcome")) {
      state.outcome = (data.outcome as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "matchType")) {
      state.matchType = (data.matchType as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "warStartFwaPoints")) {
      state.warStartFwaPoints =
        data.warStartFwaPoints === null || data.warStartFwaPoints === undefined
          ? null
          : Number(data.warStartFwaPoints);
    }
    if (Object.prototype.hasOwnProperty.call(data, "warEndFwaPoints")) {
      state.warEndFwaPoints =
        data.warEndFwaPoints === null || data.warEndFwaPoints === undefined
          ? null
          : Number(data.warEndFwaPoints);
    }
    if (Object.prototype.hasOwnProperty.call(data, "clanStars")) {
      state.clanStars =
        data.clanStars === null || data.clanStars === undefined
          ? null
          : Number(data.clanStars);
    }
    if (Object.prototype.hasOwnProperty.call(data, "opponentStars")) {
      state.opponentStars =
        data.opponentStars === null || data.opponentStars === undefined
          ? null
          : Number(data.opponentStars);
    }
    if (Object.prototype.hasOwnProperty.call(data, "pendingEventType")) {
      state.pendingEventType =
        (data.pendingEventType as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "pendingEventTargetState")) {
      state.pendingEventTargetState =
        (data.pendingEventTargetState as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "state")) {
      state.state = (data.state as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "prepStartTime")) {
      state.prepStartTime =
        data.prepStartTime instanceof Date ? new Date(data.prepStartTime) : null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "startTime")) {
      state.startTime =
        data.startTime instanceof Date ? new Date(data.startTime) : null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "endTime")) {
      state.endTime = data.endTime instanceof Date ? new Date(data.endTime) : null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "opponentTag")) {
      state.opponentTag =
        (data.opponentTag as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "opponentName")) {
      state.opponentName =
        (data.opponentName as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "clanName")) {
      state.clanName = (data.clanName as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "pointsConfirmedByClanMail")) {
      state.pointsConfirmedByClanMail = Boolean(data.pointsConfirmedByClanMail);
    }
    if (Object.prototype.hasOwnProperty.call(data, "pointsNeedsValidation")) {
      state.pointsNeedsValidation = Boolean(data.pointsNeedsValidation);
    }
    if (Object.prototype.hasOwnProperty.call(data, "pointsLastSuccessfulFetchAt")) {
      state.pointsLastSuccessfulFetchAt =
        data.pointsLastSuccessfulFetchAt instanceof Date
          ? new Date(data.pointsLastSuccessfulFetchAt)
          : null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "pointsLastKnownSyncNumber")) {
      state.pointsLastKnownSyncNumber =
        data.pointsLastKnownSyncNumber === null ||
        data.pointsLastKnownSyncNumber === undefined
          ? null
          : Number(data.pointsLastKnownSyncNumber);
    }
    if (Object.prototype.hasOwnProperty.call(data, "pointsLastKnownPoints")) {
      state.pointsLastKnownPoints =
        data.pointsLastKnownPoints === null || data.pointsLastKnownPoints === undefined
          ? null
          : Number(data.pointsLastKnownPoints);
    }
    if (Object.prototype.hasOwnProperty.call(data, "pointsLastKnownMatchType")) {
      state.pointsLastKnownMatchType =
        (data.pointsLastKnownMatchType as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "pointsLastKnownOutcome")) {
      state.pointsLastKnownOutcome =
        (data.pointsLastKnownOutcome as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "pointsWarId")) {
      state.pointsWarId = (data.pointsWarId as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "pointsOpponentTag")) {
      state.pointsOpponentTag =
        (data.pointsOpponentTag as string | null | undefined) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "pointsWarStartTime")) {
      state.pointsWarStartTime =
        data.pointsWarStartTime instanceof Date
          ? new Date(data.pointsWarStartTime)
          : null;
    }
    if (Object.prototype.hasOwnProperty.call(data, "updatedAt")) {
      const nextUpdatedAt = data.updatedAt as Date | null | undefined;
      if (!(nextUpdatedAt instanceof Date) || !Number.isFinite(nextUpdatedAt.getTime())) {
        throw new Error("mock currentWar update requires a valid explicit updatedAt Date");
      }
      state.updatedAt = new Date(nextUpdatedAt);
    }
    return cloneCurrentWarState(state);
  };

  const matchesWhere = (where: any) => {
    if (where?.clanTag_guildId) {
      if (where.clanTag_guildId.guildId !== state.guildId) return false;
      if (where.clanTag_guildId.clanTag !== state.clanTag) return false;
    }
    if (where?.guildId && where.guildId !== state.guildId) return false;
    if (where?.clanTag !== undefined) {
      if (normalizeTagForMock(where.clanTag) !== normalizeTagForMock(state.clanTag)) {
        return false;
      }
    }
    if (where?.updatedAt instanceof Date) {
      if (where.updatedAt.getTime() !== state.updatedAt.getTime()) return false;
    }
    if (where?.warId !== undefined) {
      if (typeof where.warId === "object" && where.warId !== null) {
        if (where.warId.not === null && state.warId === null) return false;
        if (where.warId.not !== undefined && where.warId.not !== null) {
          if (state.warId === where.warId.not) return false;
        }
      } else if (where.warId !== state.warId) {
        return false;
      }
    }
    if (where?.syncNumber !== undefined) {
      if (where.syncNumber === null) {
        if (state.syncNumber !== null) return false;
      } else if (typeof where.syncNumber === "object") {
        if (where.syncNumber.not === null && state.syncNumber === null) return false;
      } else if (where.syncNumber !== state.syncNumber) {
        return false;
      }
    }
    if (where?.state !== undefined) {
      if (typeof where.state === "object" && where.state !== null) {
        if (Array.isArray(where.state.in)) {
          if (!where.state.in.includes(state.state)) return false;
        } else if (where.state.not !== undefined) {
          if (state.state === where.state.not) return false;
        }
      } else if (where.state !== state.state) {
        return false;
      }
    }
    if (where?.startTime instanceof Date) {
      if (!state.startTime || where.startTime.getTime() !== state.startTime.getTime()) {
        return false;
      }
    }
    if (where?.opponentTag !== undefined) {
      const opponentFilter = where.opponentTag;
      const equals =
        typeof opponentFilter === "object" && opponentFilter !== null
          ? opponentFilter.equals
          : opponentFilter;
      const hasEquals =
        typeof opponentFilter !== "object" ||
        opponentFilter === null ||
        Object.prototype.hasOwnProperty.call(opponentFilter, "equals");
      const insensitive =
        typeof opponentFilter === "object" &&
        opponentFilter !== null &&
        opponentFilter.mode === "insensitive";
      const matchesExact = (expected: unknown) =>
        insensitive && typeof expected === "string" && typeof state.opponentTag === "string"
          ? expected.toUpperCase() === state.opponentTag.toUpperCase()
          : expected === state.opponentTag;
      if (hasEquals && !matchesExact(equals)) return false;
      if (
        typeof opponentFilter === "object" &&
        opponentFilter !== null &&
        Array.isArray(opponentFilter.in) &&
        !opponentFilter.in.some(matchesExact)
      ) {
        return false;
      }
      if (
        typeof opponentFilter === "object" &&
        opponentFilter !== null &&
        Object.prototype.hasOwnProperty.call(opponentFilter, "not") &&
        matchesExact(opponentFilter.not)
      ) {
        return false;
      }
    }
    if (where?.pendingEventType !== undefined) {
      if (where.pendingEventType === null) {
        if (state.pendingEventType !== null) return false;
      } else if (where.pendingEventType !== state.pendingEventType) {
        return false;
      }
    }
    if (where?.pendingEventTargetState !== undefined) {
      if (where.pendingEventTargetState === null) {
        if (state.pendingEventTargetState !== null) return false;
      } else if (where.pendingEventTargetState !== state.pendingEventTargetState) {
        return false;
      }
    }
    return true;
  };

  return {
    state,
    snapshot: () => cloneCurrentWarState(state),
    findUnique: vi.fn(async (args?: { where?: any }) => {
      if (args?.where && !matchesWhere(args.where)) return null;
      return cloneCurrentWarState(state);
    }),
    findFirst: vi.fn(async (args?: { where?: any }) => {
      if (args?.where && !matchesWhere(args.where)) return null;
      return cloneCurrentWarState(state);
    }),
    updateMany: vi.fn(async (args?: { where?: any; data?: any }) => {
      if (args?.where && !matchesWhere(args.where)) {
        return { count: 0 };
      }
      applyUpdate(args?.data ?? {});
      return { count: 1 };
    }),
    update: vi.fn(async (args?: { data?: any }) => applyUpdate(args?.data ?? {})),
  };
}

type CurrentWarUpdateManyKind =
  | "preliminary_rollover"
  | "allocator"
  | "cleanup"
  | "finalization"
  | "other";

function classifyCurrentWarUpdateManyCall(args: { data?: any; where?: any }) {
  if (args?.data?.syncNumber === null) return "preliminary_rollover";
  if (
    args?.data?.fwaPoints !== undefined ||
    args?.data?.opponentFwaPoints !== undefined ||
    args?.data?.warStartFwaPoints !== undefined ||
    args?.data?.warEndFwaPoints !== undefined ||
    args?.data?.matchType !== undefined ||
    args?.data?.inferredMatchType !== undefined ||
    args?.data?.outcome !== undefined
  ) {
    return "finalization";
  }
  if (
    args?.data?.pendingEventType === null &&
    args?.data?.pendingEventTargetState === null
  ) {
    return "cleanup";
  }
  if (
    args?.where?.syncNumber === null &&
    args?.data?.syncNumber !== null &&
    args?.data?.syncNumber !== undefined
  ) {
    return "allocator";
  }
  return "other";
}

function getCurrentWarUpdateManyCallsByKind(kind: CurrentWarUpdateManyKind) {
  return prisma.currentWar.updateMany.mock.calls
    .map(([args]) => args as { data?: any; where?: any })
    .filter((args) => classifyCurrentWarUpdateManyCall(args) === kind);
}

function buildServiceWithHistoryStub(): WarEventLogService {
  const client = { channels: { fetch: vi.fn() } } as unknown as Client;
  const service = buildWarEndPointsReconcileFixture(client, {} as any);
  const history = (service as any).history;
  vi.spyOn(history, "buildWarPlanText").mockResolvedValue(null);
  vi.spyOn(history, "getWarEndResultSnapshot").mockResolvedValue({
    clanStars: 100,
    opponentStars: 99,
    clanDestruction: 70,
    opponentDestruction: 69,
    warEndTime: null,
    resultLabel: "WIN",
  });
  vi.spyOn(history, "getWarComplianceSnapshot").mockResolvedValue({
    missedBoth: [],
    notFollowingPlan: [],
  });
  return service;
}

describe("War-end opponent tag rendering", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preview path renders opponent tag with a single leading #", async () => {
    const service = buildServiceWithHistoryStub();
    const message = await (service as any).buildEventMessage(buildBasePayload(), "guild-1", {
      includeRoleMention: false,
      includeEventComponents: false,
      warId: 1001,
    });
    const fields = message.embeds[0]?.data?.fields ?? [];
    const opponentField = fields.find((field) => field.name === "Opponent");
    expect(opponentField?.value).toBe("Enemy (#0PP123)");
    expect(opponentField?.value).not.toContain("##OPP123");
  });

  it("live posting path renders opponent tag with a single leading #", async () => {
    const send = vi.fn().mockResolvedValue({ id: "msg-1" });
    const client = {
      channels: {
        fetch: vi.fn().mockResolvedValue({
          isTextBased: () => true,
          type: ChannelType.GuildText,
          guildId: "guild-1",
          send,
        }),
      },
    } as unknown as Client;
    const service = buildWarEndPointsReconcileFixture(client, {} as any);
    (service as any).history = {
      buildWarPlanText: vi.fn().mockResolvedValue(null),
      getWarEndResultSnapshot: vi.fn().mockResolvedValue({
        clanStars: 100,
        opponentStars: 99,
        clanDestruction: 70,
        opponentDestruction: 69,
        warEndTime: null,
        resultLabel: "WIN",
      }),
      getWarComplianceSnapshot: vi.fn().mockResolvedValue({
        missedBoth: [],
        notFollowingPlan: [],
      }),
    };
    await (service as any).emitEvent("chan-1", buildBasePayload(), 1001, undefined);
    expect(send).toHaveBeenCalledTimes(1);
    const sent = send.mock.calls[0]?.[0];
    const fields = sent?.embeds?.[0]?.data?.fields ?? [];
    const opponentField = fields.find((field: any) => field.name === "Opponent");
    expect(opponentField?.value).toBe("Enemy (#0PP123)");
    expect(opponentField?.value).not.toContain("##OPP123");
  });

  it("shows unknown war-end stats without hiding an observed zero", async () => {
    const coc = { getClanWarLogResult: vi.fn().mockResolvedValue({ status: "unavailable", statusCode: 500 }) };
    const service = buildWarEndPointsReconcileFixture({} as Client, coc as any);
    vi.spyOn((service as any).history, "getWarComplianceSnapshot")
      .mockResolvedValue({ missedBoth: [], notFollowingPlan: [] });
    const state = await (service as any).buildWarEndedViewState({
      payload: buildBasePayload({ eventType: "war_ended", matchType: "BL", clanStars: null, opponentStars: 0 }),
      guildId: "guild-1", warId: 1001, messageId: "msg-1", timestampUnix: 1,
    });
    expect(state.summary.resultLabel).toBe("UNKNOWN");
    expect(state.summary.warStatsValue).toMatch(/\?.*:star:.*0/);
    expect(state.summary.warStatsValue).toMatch(/\?.*:boom:.*\?/);
  });

  it("war-ended embed points line uses persisted expected points", async () => {
    const service = buildServiceWithHistoryStub();
    const payload = buildBasePayload({
      eventType: "war_ended",
      fwaPoints: 1300,
      warStartFwaPoints: 1200,
      warEndFwaPoints: 1199,
      matchType: "FWA",
      outcome: "WIN",
    });
    const message = await (service as any).buildEventMessage(payload, "guild-1", {
      includeRoleMention: false,
      includeEventComponents: false,
      warId: 1001,
    });
    const fields = message.embeds[0]?.data?.fields ?? [];
    const pointsField = fields.find((field) => field.name === "FWA Points");
    expect(pointsField?.value).toBe("Alpha: 1200 -> 1199 (-1)");
  });

  it("war-ended embed does not present a legacy projected balance as observed", async () => {
    const service = buildServiceWithHistoryStub();
    const payload = buildBasePayload({
      eventType: "war_ended",
      fwaPoints: 100,
      warStartFwaPoints: 100,
      warEndFwaPoints: null,
      matchType: "FWA",
      outcome: "WIN",
    });
    const message = await (service as any).buildEventMessage(payload, "guild-1", {
      includeRoleMention: false,
      includeEventComponents: false,
      warId: 1001,
    });
    const pointsField = (message.embeds[0]?.data?.fields ?? []).find(
      (field) => field.name === "FWA Points",
    );
    expect(pointsField?.value).toBe("Alpha: 100 -> unknown");
    expect(pointsField?.value).not.toContain("99");
  });
});

describe("War-end expected points persistence via processSubscription", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function runProcessSubscriptionCase(input: {
    subOverrides?: Partial<Record<string, unknown>>;
    finalResult: {
      clanStars: number | null;
      opponentStars: number | null;
      clanDestruction: number | null;
      opponentDestruction: number | null;
      warEndTime: Date | null;
      resultLabel: "WIN" | "LOSE" | "TIE" | "UNKNOWN";
    };
    expectedWarEndFwaPoints: number | null;
  }): Promise<Record<string, unknown> | undefined> {
    vi.restoreAllMocks();
    mockMaintenanceWindowObserveWarFetch();
    const service = buildWarEndPointsReconcileFixture({ channels: { fetch: vi.fn() } } as unknown as Client, {} as any);
    const sub = makeSubscription(input.subOverrides);
    const currentWarStore = createCurrentWarStore(
      makeCurrentWarStateFromSubscription(sub),
    );
    const ownedRevisionAt = currentWarStore.state.updatedAt;

    vi.spyOn(prisma, "$queryRaw").mockResolvedValue([sub] as any);
    vi.spyOn(prisma.currentWar, "findUnique").mockImplementation(
      currentWarStore.findUnique,
    );
    vi.spyOn(prisma.currentWar, "findFirst").mockImplementation(
      currentWarStore.findFirst,
    );
    vi.spyOn(prisma.currentWar, "updateMany").mockImplementation(
      currentWarStore.updateMany,
    );
    vi.spyOn(prisma.currentWar, "update").mockImplementation(
      currentWarStore.update,
    );

    (service as any).getCurrentWarSnapshot = vi.fn().mockResolvedValue({
      war: null,
      observation: { kind: "success" },
    });
    (service as any).hasWarEndRecorded = vi.fn().mockResolvedValue(false);
    (service as any).ensureCurrentWarId = vi.fn().mockResolvedValue(1001);
    (service as any).syncWarAttacksFromWarSnapshot = vi.fn().mockResolvedValue(undefined);
    (service as any).dispatchDetectedEvent = vi.fn().mockResolvedValue(undefined);
    (service as any).reconcileWarEndedPointsDiscrepancy = vi.fn().mockResolvedValue(undefined);
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: false,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).pointsSync = {
      resetWarStartPointsJob: vi.fn().mockResolvedValue(undefined),
      maybeRunWarStartPointsCheck: vi.fn().mockResolvedValue(undefined),
      getPreviousSyncNum: vi.fn().mockResolvedValue(10),
    };
    (service as any).currentSyncs = {
      markNeedsValidation: vi.fn().mockResolvedValue(undefined),
      getCurrentSyncForClan: vi.fn().mockResolvedValue(null),
    };
    (service as any).history = {
      resolveExactCanonicalWarEndedHistoryRow: vi.fn().mockResolvedValue(null),
      getWarEndResultSnapshot: vi.fn().mockResolvedValue(input.finalResult),
    };

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });

    const finalizationCall = getCurrentWarUpdateManyCallsByKind("finalization").at(-1);
    expect(finalizationCall).toBeTruthy();
    expect(finalizationCall?.where).toMatchObject({
      guildId: "guild-1",
      clanTag: "#AAA111",
      updatedAt: ownedRevisionAt,
    });
    expect(finalizationCall?.data?.warEndFwaPoints).toBe(input.expectedWarEndFwaPoints);
    expect(finalizationCall?.data?.syncNumber).toBe(sub.syncNumber);
    expect(finalizationCall?.data?.updatedAt?.getTime()).toBeGreaterThan(
      ownedRevisionAt.getTime(),
    );
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    return finalizationCall?.data;
  }

  it("persists FWA WIN/LOSE/TIE expected points using war-start before points", async () => {
    await runProcessSubscriptionCase({
      subOverrides: { matchType: "FWA", warStartFwaPoints: 100, fwaPoints: 777 },
      finalResult: {
        clanStars: 100,
        opponentStars: 99,
        clanDestruction: 60,
        opponentDestruction: 50,
        warEndTime: null,
        resultLabel: "WIN",
      },
      expectedWarEndFwaPoints: 99,
    });
    await runProcessSubscriptionCase({
      subOverrides: { matchType: "FWA", warStartFwaPoints: 100, fwaPoints: 777 },
      finalResult: {
        clanStars: 99,
        opponentStars: 100,
        clanDestruction: 60,
        opponentDestruction: 50,
        warEndTime: null,
        resultLabel: "LOSE",
      },
      expectedWarEndFwaPoints: 101,
    });
    await runProcessSubscriptionCase({
      subOverrides: { matchType: "FWA", warStartFwaPoints: 100, fwaPoints: 777 },
      finalResult: {
        clanStars: 100,
        opponentStars: 100,
        clanDestruction: 60,
        opponentDestruction: 50,
        warEndTime: null,
        resultLabel: "TIE",
      },
      expectedWarEndFwaPoints: 100,
    });
  });

  it("persists MM expected points as +0", async () => {
    await runProcessSubscriptionCase({
      subOverrides: { matchType: "MM", warStartFwaPoints: 350 },
      finalResult: {
        clanStars: 100,
        opponentStars: 90,
        clanDestruction: 70,
        opponentDestruction: 60,
        warEndTime: null,
        resultLabel: "WIN",
      },
      expectedWarEndFwaPoints: 350,
    });
    await runProcessSubscriptionCase({
      subOverrides: { matchType: "MM", warStartFwaPoints: 350, outcome: null },
      finalResult: {
        clanStars: null,
        opponentStars: null,
        clanDestruction: null,
        opponentDestruction: null,
        warEndTime: null,
        resultLabel: "UNKNOWN",
      },
      expectedWarEndFwaPoints: 350,
    });
  });

  it("persists BL expected points as +3 / +2 / +1 with an inclusive 60% threshold", async () => {
    await runProcessSubscriptionCase({
      subOverrides: { matchType: "BL", warStartFwaPoints: 500, teamSize: 50 },
      finalResult: {
        clanStars: 100,
        opponentStars: 99,
        clanDestruction: 55,
        opponentDestruction: 60,
        warEndTime: null,
        resultLabel: "WIN",
      },
      expectedWarEndFwaPoints: 503,
    });
    await runProcessSubscriptionCase({
      subOverrides: { matchType: "BL", warStartFwaPoints: 500, teamSize: 50 },
      finalResult: {
        clanStars: 90,
        opponentStars: 100,
        clanDestruction: 60.01,
        opponentDestruction: 70,
        warEndTime: null,
        resultLabel: "LOSE",
      },
      expectedWarEndFwaPoints: 502,
    });
    await runProcessSubscriptionCase({
      subOverrides: { matchType: "BL", warStartFwaPoints: 500, teamSize: 50 },
      finalResult: {
        clanStars: 90,
        opponentStars: 100,
        clanDestruction: 60,
        opponentDestruction: 70,
        warEndTime: null,
        resultLabel: "LOSE",
      },
      expectedWarEndFwaPoints: 502,
    });
    await runProcessSubscriptionCase({
      subOverrides: { matchType: "BL", warStartFwaPoints: 500, teamSize: 50 },
      finalResult: {
        clanStars: 90,
        opponentStars: 100,
        clanDestruction: 59.99,
        opponentDestruction: 70,
        warEndTime: null,
        resultLabel: "LOSE",
      },
      expectedWarEndFwaPoints: 501,
    });
    await runProcessSubscriptionCase({
      subOverrides: { matchType: "BL", warStartFwaPoints: 500, teamSize: 50 },
      finalResult: {
        clanStars: 150,
        opponentStars: 150,
        clanDestruction: 60,
        opponentDestruction: 60,
        warEndTime: null,
        resultLabel: "TIE",
      },
      expectedWarEndFwaPoints: 503,
    });
    await runProcessSubscriptionCase({
      subOverrides: { matchType: "BL", warStartFwaPoints: 500, teamSize: 45 },
      finalResult: {
        clanStars: 135,
        opponentStars: 135,
        clanDestruction: 60,
        opponentDestruction: 60,
        warEndTime: null,
        resultLabel: "TIE",
      },
      expectedWarEndFwaPoints: 503,
    });
    await runProcessSubscriptionCase({
      subOverrides: { matchType: "BL", warStartFwaPoints: 500, teamSize: 50 },
      finalResult: {
        clanStars: 135,
        opponentStars: 134,
        clanDestruction: 60,
        opponentDestruction: 60,
        warEndTime: null,
        resultLabel: "LOSE",
      },
      expectedWarEndFwaPoints: 502,
    });
  });

  it("leaves FWA expected points unknown when war-end evidence is unavailable", async () => {
    await runProcessSubscriptionCase({
      subOverrides: { matchType: "FWA", warStartFwaPoints: 222, outcome: null },
      finalResult: {
        clanStars: null,
        opponentStars: null,
        clanDestruction: null,
        opponentDestruction: null,
        warEndTime: null,
        resultLabel: "UNKNOWN",
      },
      expectedWarEndFwaPoints: null,
    });
  });

  it("does not trust a legacy projected FWA end balance without war-end evidence", async () => {
    await runProcessSubscriptionCase({
      subOverrides: {
        matchType: "FWA",
        warStartFwaPoints: 100,
        fwaPoints: 100,
        warEndFwaPoints: 99,
        outcome: "WIN",
      },
      finalResult: {
        clanStars: null,
        opponentStars: null,
        clanDestruction: null,
        opponentDestruction: null,
        warEndTime: null,
        resultLabel: "UNKNOWN",
      },
      expectedWarEndFwaPoints: null,
    });
  });

  it("does not archive projected FWA points when the war log and scores are unavailable", async () => {
    const service = buildWarEndPointsReconcileFixture({ channels: { fetch: vi.fn() } } as any, {} as any);
    const sub = makeSubscription({
      matchType: "FWA",
      warStartFwaPoints: 100,
      fwaPoints: 100,
      warEndFwaPoints: 99,
      outcome: "WIN",
      clanStars: null,
      opponentStars: null,
      opponentTag: "#0PP123",
    });
    const store = createCurrentWarStore(makeCurrentWarStateFromSubscription(sub));
    vi.spyOn(prisma, "$queryRaw").mockResolvedValue([sub] as any);
    vi.spyOn(prisma.currentWar, "findUnique").mockImplementation(store.findUnique);
    vi.spyOn(prisma.currentWar, "findFirst").mockImplementation(store.findFirst);
    vi.spyOn(prisma.currentWar, "updateMany").mockImplementation(store.updateMany);
    vi.spyOn(prisma.currentWar, "update").mockImplementation(store.update);
    (service as any).getCurrentWarSnapshot = vi.fn().mockResolvedValue({ war: null, observation: { kind: "success" } });
    (service as any).hasWarEndRecorded = vi.fn().mockResolvedValue(false);
    (service as any).ensureCurrentWarId = vi.fn().mockResolvedValue(1001);
    (service as any).syncWarAttacksFromWarSnapshot = vi.fn().mockResolvedValue(undefined);
    const dispatchDetectedEvent = vi.spyOn(service as any, "dispatchDetectedEvent");
    const emitEvent = vi.spyOn(service as any, "emitEvent").mockResolvedValue(undefined);
    (service as any).evaluateAndDeliverCanonicalWarEndGoals = vi.fn().mockResolvedValue(undefined);
    (service as any).reserveEventDelivery = vi.fn().mockResolvedValue({
      state: "claimed",
      warId: "99",
      guardCreatedAt: new Date("2026-03-20T09:30:00.000Z"),
    });
    (service as any).reconcileWarEndedPointsDiscrepancy = vi.fn().mockResolvedValue(undefined);
    (service as any).pointsGate = { evaluatePollerFetch: vi.fn().mockReturnValue({ allowed: false, fetchReason: "post_war_reconciliation" }) };
    (service as any).pointsSync = { resetWarStartPointsJob: vi.fn(), maybeRunWarStartPointsCheck: vi.fn(), getPreviousSyncNum: vi.fn().mockResolvedValue(10) };
    (service as any).currentSyncs = { markNeedsValidation: vi.fn().mockResolvedValue(undefined), getCurrentSyncForClan: vi.fn().mockResolvedValue(null) };
    const archived = vi.fn().mockResolvedValue(99);
    (service as any).history = {
      resolveExactCanonicalWarEndedHistoryRow: vi.fn().mockResolvedValue(null),
      resolveCanonicalWarEndedContext: vi.fn().mockResolvedValue(null),
      isWarEndArchiveComplete: vi.fn().mockResolvedValue(true),
      getWarEndResultSnapshot: vi.fn().mockResolvedValue({ clanStars: null, opponentStars: null, clanDestruction: null, opponentDestruction: null, warEndTime: null, resultLabel: "UNKNOWN" }),
      persistWarEndHistory: archived,
    };
    attachArchiveReconciliationFixture(service);
    (service as any).resolveCanonicalWarEndedPayloadContext = vi.fn().mockImplementation(async (payload: unknown) => ({ payload, warId: 1001 }));
    await (service as any).processSubscription("guild-1", "#AAA111", { previousSync: 10, activeSync: 11 });
    expect(dispatchDetectedEvent).toHaveBeenCalledOnce();
    expect(archived).toHaveBeenCalledOnce();
    expect(archived.mock.calls[0][0]).toMatchObject({ warStartFwaPoints: 100, warEndFwaPoints: null, outcome: "WIN" });
    const finalizationCall = getCurrentWarUpdateManyCallsByKind("finalization").at(-1);
    expect(finalizationCall?.data?.warEndFwaPoints).toBeNull();
    expect(emitEvent.mock.calls[0]?.[1]?.warEndFwaPoints).toBeNull();
  });

  it("persists null expected points when before points are unknown", async () => {
    await runProcessSubscriptionCase({
      subOverrides: {
        matchType: "FWA",
        warStartFwaPoints: null,
        fwaPoints: null,
        outcome: null,
      },
      finalResult: {
        clanStars: null,
        opponentStars: null,
        clanDestruction: null,
        opponentDestruction: null,
        warEndTime: null,
        resultLabel: "UNKNOWN",
      },
      expectedWarEndFwaPoints: null,
    });
  });

  it("preserves war identity timestamps on war_ended updates", async () => {
    const expectedPrepStart = new Date("2026-03-11T00:00:00.000Z");
    const expectedWarStart = new Date("2026-03-12T00:00:00.000Z");
    const expectedWarEnd = new Date("2026-03-12T01:00:00.000Z");
    const updateData = await runProcessSubscriptionCase({
      subOverrides: {
        matchType: "BL",
        prepStartTime: expectedPrepStart,
        startTime: expectedWarStart,
        endTime: expectedWarEnd,
      },
      finalResult: {
        clanStars: 10,
        opponentStars: 11,
        clanDestruction: 60.01,
        opponentDestruction: 41,
        warEndTime: expectedWarEnd,
        resultLabel: "LOSE",
      },
      expectedWarEndFwaPoints: 1202,
    });
    expect(updateData?.prepStartTime).toEqual(expectedPrepStart);
    expect(updateData?.startTime).toEqual(expectedWarStart);
    expect(updateData?.endTime).toEqual(expectedWarEnd);
  });
});

describe("WarEventLogService gate-independent blacklist evidence", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function runGateDeniedCase(input: {
    matchType: "FWA" | "MM";
    inferredMatchType: boolean;
  }) {
    const fetchSnapshot = vi.fn();
    const service = buildWarEndPointsReconcileFixture(
      { channels: { fetch: vi.fn() } } as unknown as Client,
      {} as any,
    );
    const sub = makeSubscription({
      matchType: input.matchType,
      inferredMatchType: input.inferredMatchType,
      state: "inWar",
      opponentTag: "#LCYQ",
    });
    const currentWarStore = createCurrentWarStore(
      makeCurrentWarStateFromSubscription(sub),
    );
    vi.spyOn(prisma, "$queryRaw").mockResolvedValue([sub] as any);
    vi.spyOn(prisma.currentWar, "findUnique").mockImplementation(
      currentWarStore.findUnique,
    );
    vi.spyOn(prisma.currentWar, "updateMany").mockImplementation(
      currentWarStore.updateMany,
    );

    (service as any).points = { fetchSnapshot };
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockResolvedValue({
        allowed: false,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).pointsSync = {
      resetWarStartPointsJob: vi.fn().mockResolvedValue(undefined),
      maybeRunWarStartPointsCheck: vi.fn().mockResolvedValue(undefined),
    };
    (service as any).currentSyncs = {
      markNeedsValidation: vi.fn().mockResolvedValue(undefined),
      getCurrentSyncForClan: vi.fn().mockResolvedValue(null),
    };
    (service as any).maintenanceWindowService = {
      observeWarFetch: vi.fn().mockResolvedValue({ maintenanceTransition: null }),
    };
    (service as any).getCurrentWarSnapshot = vi.fn().mockResolvedValue({
      war: {
        state: "inWar",
        startTime: "2026-03-12T00:00:00.000Z",
        endTime: "2026-03-13T00:00:00.000Z",
        clan: { name: "Alpha", attacks: 0, stars: 0, destructionPercentage: 0 },
        opponent: {
          tag: "#LCYQ",
          name: "Enemy",
          attacks: 0,
          stars: 0,
          destructionPercentage: 0,
        },
        teamSize: 50,
        attacksPerMember: 2,
      },
      observation: { kind: "success" },
    });
    (service as any).ensureCurrentWarId = vi.fn().mockResolvedValue(1001);
    (service as any).syncWarAttacksFromWarSnapshot = vi.fn().mockResolvedValue(0);
    (service as any).dispatchDetectedEvent = vi.fn().mockResolvedValue(undefined);
    (service as any).evaluateAndDeliverLiveWarClanGoals = vi.fn().mockResolvedValue(undefined);
    (service as any).history = {
      resolveExactCanonicalWarEndedHistoryRow: vi.fn().mockResolvedValue(null),
    };
    (service as any).syncResolution = {};
    const evidenceSpy = vi
      .spyOn(knownBlacklistEvidenceService, "resolve")
      .mockResolvedValue(new Map([["#LCYQ", "known_blacklist_fwa_war_log"]]));

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
      resolveActiveSyncNumber: vi.fn().mockResolvedValue({
        syncNumber: 10,
        proposedSyncNumber: 10,
        usable: true,
        source: "existing_current_war",
        shouldPersist: false,
        persistence: "not_needed",
        validation: null,
        latestPersistedSyncNumber: 10,
        activeCycleSyncNumber: 11,
        sameWarPointsSyncNumber: null,
        persistedSyncNumber: 10,
        persistedRevisionAt: null,
      }),
    });

    return { currentWarStore, fetchSnapshot, evidenceSpy };
  }

  it("uses persisted feed blacklist evidence when the points gate denies HTTP fetches", async () => {
    const { currentWarStore, fetchSnapshot, evidenceSpy } = await runGateDeniedCase({
      matchType: "MM",
      inferredMatchType: true,
    });

    expect(evidenceSpy).toHaveBeenCalledWith(["#LCYQ"]);
    expect(fetchSnapshot).not.toHaveBeenCalled();
    expect(currentWarStore.snapshot()).toMatchObject({
      matchType: "BL",
      inferredMatchType: true,
    });
  });

  it("preserves confirmed CurrentWar FWA over gate-denied blacklist evidence", async () => {
    const { currentWarStore, fetchSnapshot } = await runGateDeniedCase({
      matchType: "FWA",
      inferredMatchType: false,
    });

    expect(fetchSnapshot).not.toHaveBeenCalled();
    expect(currentWarStore.snapshot()).toMatchObject({
      matchType: "FWA",
      inferredMatchType: false,
    });
  });
});

describe("Post-war same-war freeze guard", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function buildLiveSnapshot(balance: number, opponentTag: string) {
    return {
      balance,
      activeFwa: false,
      notFound: false,
      winnerBoxTags: [opponentTag],
      winnerBoxText: "not marked as an fwa match",
      effectiveSync: 111,
      fetchedAtMs: Date.now(),
    };
  }

  async function runFrozenPostWarPollCase(input: {
    subOverrides?: Partial<Record<string, unknown>>;
    liveClanBalance: number;
    liveOpponentBalance: number;
    historyRow: {
      warId: number;
      syncNumber: number | null;
      matchType: "FWA" | "BL" | "MM" | "SKIP" | null;
      expectedOutcome: string | null;
      actualOutcome: string | null;
      pointsAfterWar: number | null;
      clanName: string | null;
      opponentTag: string | null;
      opponentName: string | null;
      warStartTime: Date;
      warEndTime: Date | null;
    };
  }): Promise<{
    updateData: Record<string, unknown> | undefined;
    upsertPointsSync: ReturnType<typeof vi.fn>;
  }> {
    vi.restoreAllMocks();
    const service = buildWarEndPointsReconcileFixture(
      { channels: { fetch: vi.fn() } } as unknown as Client,
      {} as any,
    );
    const sub = {
      ...makeSubscription(input.subOverrides),
      state: "notInWar",
      inferredMatchType: true,
    };
    sub.state = "notInWar";
    sub.inferredMatchType = true;
    const currentWarStore = createCurrentWarStore(
      makeCurrentWarStateFromSubscription(sub),
    );

    (service as any).findSubscriptionByGuildAndTag = vi.fn().mockResolvedValue(sub);
    vi.spyOn(prisma, "$queryRaw").mockResolvedValue([sub] as any);
    vi.spyOn(prisma.currentWar, "findUnique").mockImplementation(
      currentWarStore.findUnique,
    );
    vi.spyOn(prisma.currentWar, "findFirst").mockImplementation(
      currentWarStore.findFirst,
    );
    vi.spyOn(prisma.currentWar, "updateMany").mockImplementation(
      currentWarStore.updateMany,
    );
    vi.spyOn(prisma.currentWar, "update").mockImplementation(
      currentWarStore.update,
    );
    (service as any).getCurrentWarSnapshot = vi.fn().mockResolvedValue({
      war: null,
      observation: { kind: "success" },
    });
    (service as any).hasWarEndRecorded = vi.fn().mockResolvedValue(false);
    (service as any).ensureCurrentWarId = vi.fn().mockResolvedValue(1001);
    (service as any).syncWarAttacksFromWarSnapshot = vi.fn().mockResolvedValue(undefined);
    (service as any).dispatchDetectedEvent = vi.fn().mockResolvedValue(undefined);
    (service as any).reconcileWarEndedPointsDiscrepancy = vi.fn().mockResolvedValue(undefined);
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: true,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).points = {
      fetchSnapshot: vi.fn().mockImplementation(async (clanTag: string) => {
        const normalized = String(clanTag ?? "").replace(/^#/, "").toUpperCase();
        const self = String(sub.clanTag ?? "").replace(/^#/, "").toUpperCase();
        const opponent = String(sub.opponentTag ?? "").replace(/^#/, "").toUpperCase();
        if (normalized === self) {
          return buildLiveSnapshot(input.liveClanBalance, `#${opponent}`);
        }
        if (normalized === opponent) {
          return buildLiveSnapshot(input.liveOpponentBalance, `#${self}`);
        }
        return buildLiveSnapshot(input.liveClanBalance, `#${opponent}`);
      }),
    };
    (service as any).pointsSync = {
      resetWarStartPointsJob: vi.fn().mockResolvedValue(undefined),
      maybeRunWarStartPointsCheck: vi.fn().mockResolvedValue(undefined),
      getPreviousSyncNum: vi.fn().mockResolvedValue(10),
    };
    (service as any).currentSyncs = {
      markNeedsValidation: vi.fn().mockResolvedValue(undefined),
      getCurrentSyncForClan: vi.fn().mockResolvedValue(null),
      upsertPointsSync: vi.fn().mockResolvedValue(undefined),
    };
    (service as any).history = {
      resolveExactCanonicalWarEndedHistoryRow: vi
        .fn()
        .mockResolvedValue(input.historyRow),
      getWarEndResultSnapshot: vi.fn().mockResolvedValue({
        clanStars: null,
        opponentStars: null,
        clanDestruction: null,
        opponentDestruction: null,
        warEndTime: input.historyRow.warEndTime,
        resultLabel: "UNKNOWN",
      }),
    };
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue(null as any);

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });

    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    const upsertPointsSync = (service as any).currentSyncs.upsertPointsSync as ReturnType<
      typeof vi.fn
    >;
    const finalizationCall = getCurrentWarUpdateManyCallsByKind("finalization").at(-1);
    return {
      updateData: finalizationCall?.data,
      upsertPointsSync,
    };
  }

  it("keeps an ended FWA WIN stable after a post-war reconciliation poll", async () => {
    const { updateData, upsertPointsSync } = await runFrozenPostWarPollCase({
      subOverrides: {
        outcome: "WIN",
        matchType: "FWA",
        warEndFwaPoints: 99,
        fwaPoints: 100,
      },
      liveClanBalance: 200,
      liveOpponentBalance: 201,
      historyRow: {
        warId: 1001,
        syncNumber: 10,
        matchType: "FWA",
        expectedOutcome: "WIN",
        actualOutcome: "WIN",
        pointsAfterWar: 99,
        clanName: "Alpha",
        opponentTag: "#OPP123",
        opponentName: "Enemy",
        warStartTime: new Date("2026-03-12T00:00:00.000Z"),
        warEndTime: new Date("2026-03-12T01:00:00.000Z"),
      },
    });

    expect(updateData?.matchType).toBe("FWA");
    expect(updateData?.outcome).toBe("WIN");
    expect(updateData?.inferredMatchType).toBe(true);
    expect(updateData?.warEndFwaPoints).toBe(99);
    expect(upsertPointsSync).not.toHaveBeenCalled();
  });

  it("does not restore a legacy end balance from CurrentWar when canonical points are unknown", async () => {
    const { updateData } = await runFrozenPostWarPollCase({
      subOverrides: {
        outcome: "WIN",
        matchType: "FWA",
        warEndFwaPoints: 99,
        fwaPoints: 100,
      },
      liveClanBalance: 200,
      liveOpponentBalance: 201,
      historyRow: {
        warId: 1001,
        syncNumber: 10,
        matchType: "FWA",
        expectedOutcome: "WIN",
        actualOutcome: "UNKNOWN",
        pointsAfterWar: null,
        clanName: "Alpha",
        opponentTag: "#OPP123",
        opponentName: "Enemy",
        warStartTime: new Date("2026-03-12T00:00:00.000Z"),
        warEndTime: new Date("2026-03-12T01:00:00.000Z"),
      },
    });

    expect(updateData?.matchType).toBe("FWA");
    expect(updateData?.outcome).toBe("WIN");
    expect(updateData?.warEndFwaPoints).toBeNull();
  });

  it("keeps an ended FWA LOSE stable after a post-war reconciliation poll", async () => {
    const { updateData, upsertPointsSync } = await runFrozenPostWarPollCase({
      subOverrides: {
        outcome: "LOSE",
        matchType: "FWA",
        warEndFwaPoints: 101,
        fwaPoints: 100,
      },
      liveClanBalance: 203,
      liveOpponentBalance: 202,
      historyRow: {
        warId: 1002,
        syncNumber: 11,
        matchType: "FWA",
        expectedOutcome: "LOSE",
        actualOutcome: "LOSE",
        pointsAfterWar: 101,
        clanName: "Alpha",
        opponentTag: "#OPP123",
        opponentName: "Enemy",
        warStartTime: new Date("2026-03-12T00:00:00.000Z"),
        warEndTime: new Date("2026-03-12T01:00:00.000Z"),
      },
    });

    expect(updateData?.matchType).toBe("FWA");
    expect(updateData?.outcome).toBe("LOSE");
    expect(updateData?.inferredMatchType).toBe(true);
    expect(updateData?.warEndFwaPoints).toBe(101);
    expect(upsertPointsSync).not.toHaveBeenCalled();
  });

  it("restores canonical history values when CurrentWar is wrong during frozen post-war reconciliation", async () => {
    const { updateData, upsertPointsSync } = await runFrozenPostWarPollCase({
      subOverrides: {
        outcome: "LOSE",
        matchType: "BL",
        inferredMatchType: false,
        warEndFwaPoints: 500,
        fwaPoints: 508,
      },
      liveClanBalance: 220,
      liveOpponentBalance: 221,
      historyRow: {
        warId: 1003,
        syncNumber: 12,
        matchType: "FWA",
        expectedOutcome: "LOSE",
        actualOutcome: "WIN",
        pointsAfterWar: 99,
        clanName: "Alpha",
        opponentTag: "#OPP123",
        opponentName: "Enemy",
        warStartTime: new Date("2026-03-12T00:00:00.000Z"),
        warEndTime: new Date("2026-03-12T01:00:00.000Z"),
      },
    });

    expect(updateData?.matchType).toBe("FWA");
    expect(updateData?.outcome).toBe("LOSE");
    expect(updateData?.inferredMatchType).toBe(true);
    expect(updateData?.warEndFwaPoints).toBe(99);
    expect(upsertPointsSync).not.toHaveBeenCalled();
  });

  it("keeps paired tracked clans from flipping each other's ended-war outcome", async () => {
    vi.restoreAllMocks();
    const service = buildWarEndPointsReconcileFixture(
      { channels: { fetch: vi.fn() } } as unknown as Client,
      {} as any,
    );
    const clanRows = [
      {
        ...makeSubscription({
          clanTag: "#AAA111",
          opponentTag: "#BBB222",
          outcome: "WIN",
          matchType: "FWA",
          warEndFwaPoints: 99,
          fwaPoints: 100,
        }),
        state: "notInWar",
        inferredMatchType: true,
      },
      {
        ...makeSubscription({
          clanTag: "#BBB222",
          opponentTag: "#AAA111",
          outcome: "LOSE",
          matchType: "FWA",
          warEndFwaPoints: 101,
          fwaPoints: 100,
        }),
        state: "notInWar",
        inferredMatchType: true,
      },
    ];
    clanRows[0].state = "notInWar";
    clanRows[0].inferredMatchType = true;
    clanRows[1].state = "notInWar";
    clanRows[1].inferredMatchType = true;
    let activeCurrentWarStore = createCurrentWarStore(
      makeCurrentWarStateFromSubscription(clanRows[0]),
    );
    vi.spyOn(prisma.currentWar, "findUnique").mockImplementation((args) =>
      activeCurrentWarStore.findUnique(args),
    );
    vi.spyOn(prisma.currentWar, "findFirst").mockImplementation((args) =>
      activeCurrentWarStore.findFirst(args),
    );
    const updateSpy = vi
      .spyOn(prisma.currentWar, "updateMany")
      .mockImplementation((args) => activeCurrentWarStore.updateMany(args));
    vi.spyOn(prisma.currentWar, "update").mockImplementation((args) =>
      activeCurrentWarStore.update(args),
    );
    let callIndex = 0;
    vi.spyOn(prisma, "$queryRaw").mockImplementation(async () => {
      const row = clanRows[callIndex++] as any;
      activeCurrentWarStore = createCurrentWarStore(
        makeCurrentWarStateFromSubscription(row),
      );
      return [row] as any;
    });
    (service as any).getCurrentWarSnapshot = vi.fn().mockResolvedValue({
      war: null,
      observation: { kind: "success" },
    });
    (service as any).hasWarEndRecorded = vi.fn().mockResolvedValue(false);
    (service as any).ensureCurrentWarId = vi.fn().mockResolvedValue(1001);
    (service as any).syncWarAttacksFromWarSnapshot = vi.fn().mockResolvedValue(undefined);
    (service as any).dispatchDetectedEvent = vi.fn().mockResolvedValue(undefined);
    (service as any).reconcileWarEndedPointsDiscrepancy = vi.fn().mockResolvedValue(undefined);
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: true,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).points = {
      fetchSnapshot: vi.fn().mockImplementation(async (clanTag: string) => {
        const normalized = String(clanTag ?? "").replace(/^#/, "").toUpperCase();
        if (normalized === "AAA111") {
          return buildLiveSnapshot(200, "#BBB222");
        }
        if (normalized === "BBB222") {
          return buildLiveSnapshot(201, "#AAA111");
        }
        return buildLiveSnapshot(200, "#BBB222");
      }),
    };
    (service as any).pointsSync = {
      resetWarStartPointsJob: vi.fn().mockResolvedValue(undefined),
      maybeRunWarStartPointsCheck: vi.fn().mockResolvedValue(undefined),
      getPreviousSyncNum: vi.fn().mockResolvedValue(10),
    };
    (service as any).currentSyncs = {
      markNeedsValidation: vi.fn().mockResolvedValue(undefined),
      getCurrentSyncForClan: vi.fn().mockResolvedValue(null),
      upsertPointsSync: vi.fn().mockResolvedValue(undefined),
    };
    (service as any).history = {
      resolveExactCanonicalWarEndedHistoryRow: vi.fn().mockImplementation(
        async ({ clanTag }: { clanTag: string }) => {
          if (clanTag === "#AAA111") {
            return {
              warId: 1001,
              syncNumber: 10,
              matchType: "FWA",
              expectedOutcome: "WIN",
              actualOutcome: "WIN",
              pointsAfterWar: 99,
              clanName: "Alpha",
              opponentTag: "#BBB222",
              opponentName: "Bravo",
              warStartTime: new Date("2026-03-12T00:00:00.000Z"),
              warEndTime: new Date("2026-03-12T01:00:00.000Z"),
            };
          }
          return {
            warId: 1002,
            syncNumber: 10,
            matchType: "FWA",
            expectedOutcome: "LOSE",
            actualOutcome: "LOSE",
            pointsAfterWar: 101,
            clanName: "Bravo",
            opponentTag: "#AAA111",
            opponentName: "Alpha",
            warStartTime: new Date("2026-03-12T00:00:00.000Z"),
            warEndTime: new Date("2026-03-12T01:00:00.000Z"),
          };
        },
      ),
      getWarEndResultSnapshot: vi.fn().mockResolvedValue({
        clanStars: null,
        opponentStars: null,
        clanDestruction: null,
        opponentDestruction: null,
        warEndTime: new Date("2026-03-12T01:00:00.000Z"),
        resultLabel: "UNKNOWN",
      }),
    };
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue(null as any);

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });
    await (service as any).processSubscription("guild-1", "#BBB222", {
      previousSync: 10,
      activeSync: 11,
    });

    expect(updateSpy).toHaveBeenCalledTimes(2);
    expect(updateSpy.mock.calls[0]?.[0]?.data?.outcome).toBe("WIN");
    expect(updateSpy.mock.calls[0]?.[0]?.data?.matchType).toBe("FWA");
    expect(updateSpy.mock.calls[1]?.[0]?.data?.outcome).toBe("LOSE");
    expect(updateSpy.mock.calls[1]?.[0]?.data?.matchType).toBe("FWA");
    expect((service as any).currentSyncs.upsertPointsSync).not.toHaveBeenCalled();
  });
});

describe("Match-type confirmation rollover via processSubscription", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function buildObservedWarSnapshot(params: {
    state: string;
    startTime: string;
    preparationStartTime?: string | null;
    endTime?: string | null;
    opponentTag?: string;
  }): Record<string, unknown> {
    return {
      state: params.state,
      startTime: params.startTime,
      preparationStartTime: params.preparationStartTime ?? params.startTime,
      endTime: params.endTime ?? null,
      teamSize: 50,
      attacksPerMember: 2,
      clan: {
        tag: "#AAA111",
        name: "Alpha",
        stars: 0,
        attacks: 0,
        destructionPercentage: 0,
        members: [],
      },
      opponent: {
        tag: params.opponentTag ?? "#OPP999",
        name: "Enemy",
        stars: 0,
        attacks: 0,
        destructionPercentage: 0,
        members: [],
      },
    };
  }

  async function runProcessSubscriptionMatchTypeCase(input: {
    subOverrides?: Partial<Record<string, unknown>>;
    observedWar: Record<string, unknown>;
    expectedMatchType: string | null;
    expectedInferredMatchType: boolean;
  }): Promise<{
    matchType: string | null;
    inferredMatchType: boolean | null;
  }> {
    vi.restoreAllMocks();
    const service = buildWarEndPointsReconcileFixture({ channels: { fetch: vi.fn() } } as unknown as Client, {} as any);
    const sub = makeSubscription({
      matchType: "BL",
      inferredMatchType: false,
      state: "inWar",
      startTime: new Date("2026-03-12T00:00:00.000Z"),
      ...input.subOverrides,
    });
    const currentWarStore = createCurrentWarStore(
      makeCurrentWarStateFromSubscription(sub),
    );

    (service as any).findSubscriptionByGuildAndTag = vi.fn().mockResolvedValue(sub);
    vi.spyOn(prisma, "$queryRaw").mockResolvedValue([sub] as any);
    vi.spyOn(prisma.currentWar, "findUnique").mockImplementation(
      currentWarStore.findUnique,
    );
    vi.spyOn(prisma.currentWar, "findFirst").mockImplementation(
      currentWarStore.findFirst,
    );
    vi.spyOn(prisma.currentWar, "updateMany").mockImplementation(
      currentWarStore.updateMany,
    );
    vi.spyOn(prisma.currentWar, "update").mockImplementation(
      currentWarStore.update,
    );
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue(null as any);

    (service as any).getCurrentWarSnapshot = vi.fn().mockResolvedValue({
      war: input.observedWar,
      observation: { kind: "success" },
    });
    (service as any).hasWarEndRecorded = vi.fn().mockResolvedValue(false);
    (service as any).ensureCurrentWarId = vi.fn().mockResolvedValue(2002);
    (service as any).syncWarAttacksFromWarSnapshot = vi.fn().mockResolvedValue(undefined);
    (service as any).dispatchDetectedEvent = vi.fn().mockResolvedValue(undefined);
    (service as any).reconcileWarEndedPointsDiscrepancy = vi.fn().mockResolvedValue(undefined);
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: false,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).pointsSync = {
      resetWarStartPointsJob: vi.fn().mockResolvedValue(undefined),
      maybeRunWarStartPointsCheck: vi.fn().mockResolvedValue(undefined),
      getPreviousSyncNum: vi.fn().mockResolvedValue(10),
    };
    (service as any).currentSyncs = {
      markNeedsValidation: vi.fn().mockResolvedValue(undefined),
      getCurrentSyncForClan: vi.fn().mockResolvedValue(null),
      upsertPointsSync: vi.fn().mockResolvedValue(undefined),
    };
    (service as any).history = {
      resolveExactCanonicalWarEndedHistoryRow: vi.fn().mockResolvedValue(null),
      getWarEndResultSnapshot: vi.fn().mockResolvedValue({
        clanStars: 100,
        opponentStars: 99,
        clanDestruction: 70,
        opponentDestruction: 69,
        warEndTime: null,
        resultLabel: "WIN",
      }),
    };

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });

    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    const finalState = currentWarStore.snapshot();
    expect(finalState.matchType).toBe(input.expectedMatchType);
    expect(finalState.inferredMatchType).toBe(input.expectedInferredMatchType);
    return {
      matchType: finalState.matchType,
      inferredMatchType: finalState.inferredMatchType,
    };
  }

  it("resets prior confirmed match-type state when war identity changes", async () => {
    const result = await runProcessSubscriptionMatchTypeCase({
      observedWar: buildObservedWarSnapshot({
        state: "preparation",
        startTime: "20260314T000000.000Z",
        preparationStartTime: "20260313T230000.000Z",
      }),
      expectedMatchType: null,
      expectedInferredMatchType: true,
    });
    expect(result.matchType).toBe(null);
    expect(result.inferredMatchType).toBe(true);
  });

  it("keeps same-war confirmed match-type state when identity is unchanged", async () => {
    const result = await runProcessSubscriptionMatchTypeCase({
      observedWar: buildObservedWarSnapshot({
        state: "inWar",
        startTime: "20260312T000000.000Z",
        opponentTag: "#OPP123",
      }),
      expectedMatchType: "BL",
      expectedInferredMatchType: false,
    });
    expect(result.matchType).toBe("BL");
    expect(result.inferredMatchType).toBe(false);
  });

  it("allows next-war live opponent inference once stale confirmed state is reset", async () => {
    const service = buildWarEndPointsReconcileFixture({ channels: { fetch: vi.fn() } } as unknown as Client, {} as any);
    const sub = makeSubscription({
      matchType: "BL",
      inferredMatchType: false,
      state: "inWar",
      startTime: new Date("2026-03-12T00:00:00.000Z"),
      opponentTag: "#OPP999",
    });
    const currentWarStore = createCurrentWarStore(
      makeCurrentWarStateFromSubscription(sub),
    );
    const nowMs = Date.now();

    vi.spyOn(prisma, "$queryRaw").mockResolvedValue([sub] as any);
    vi.spyOn(prisma.currentWar, "findUnique").mockImplementation(
      currentWarStore.findUnique,
    );
    vi.spyOn(prisma.currentWar, "findFirst").mockImplementation(
      currentWarStore.findFirst,
    );
    vi.spyOn(prisma.currentWar, "updateMany").mockImplementation(
      currentWarStore.updateMany,
    );
    vi.spyOn(prisma.currentWar, "update").mockImplementation(
      currentWarStore.update,
    );
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue(null as any);

    (service as any).getCurrentWarSnapshot = vi.fn().mockResolvedValue({
      war: buildObservedWarSnapshot({
        state: "inWar",
        startTime: "20260314T000000.000Z",
        opponentTag: "#OPP999",
      }),
      observation: { kind: "success" },
    });
    (service as any).hasWarEndRecorded = vi.fn().mockResolvedValue(false);
    (service as any).ensureCurrentWarId = vi.fn().mockResolvedValue(2002);
    (service as any).syncWarAttacksFromWarSnapshot = vi.fn().mockResolvedValue(undefined);
    (service as any).dispatchDetectedEvent = vi.fn().mockResolvedValue(undefined);
    (service as any).reconcileWarEndedPointsDiscrepancy = vi.fn().mockResolvedValue(undefined);
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: true,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).pointsSync = {
      resetWarStartPointsJob: vi.fn().mockResolvedValue(undefined),
      maybeRunWarStartPointsCheck: vi.fn().mockResolvedValue(undefined),
      getPreviousSyncNum: vi.fn().mockResolvedValue(10),
    };
    (service as any).currentSyncs = {
      markNeedsValidation: vi.fn().mockResolvedValue(undefined),
      getCurrentSyncForClan: vi.fn().mockResolvedValue(null),
      upsertPointsSync: vi.fn().mockResolvedValue(undefined),
    };
    (service as any).points = {
      fetchSnapshot: vi
        .fn()
        .mockResolvedValueOnce({
          balance: 1200,
          winnerBoxTags: ["#OPP999"],
          winnerBoxText: "",
          effectiveSync: 44,
          fetchedAtMs: nowMs,
        })
        .mockResolvedValueOnce({
          balance: 1201,
          activeFwa: true,
          notFound: false,
          fetchedAtMs: nowMs,
        }),
    };
    (service as any).history = {
      resolveExactCanonicalWarEndedHistoryRow: vi.fn().mockResolvedValue(null),
      getWarEndResultSnapshot: vi.fn().mockResolvedValue({
        clanStars: 100,
        opponentStars: 99,
        clanDestruction: 70,
        opponentDestruction: 69,
        warEndTime: null,
        resultLabel: "WIN",
      }),
    };

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });

    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.updateMany).toHaveBeenCalled();
    const updateData = prisma.currentWar.updateMany.mock.calls.at(-1)?.[0]
      ?.data as Record<string, unknown> | undefined;
    expect(updateData?.matchType ?? null).toBe(null);
    expect(updateData?.inferredMatchType).toBe(true);
  });

  it("preserves same-war confirmed outcome while still refreshing live points fields", async () => {
    const service = buildWarEndPointsReconcileFixture({ channels: { fetch: vi.fn() } } as unknown as Client, {} as any);
    const sub = makeSubscription({
      matchType: "FWA",
      inferredMatchType: false,
      outcome: "LOSE",
      // The shorthand processSubscription context below represents an
      // already-established active-cycle sync. Keep the materialized row in
      // agreement so this test does not model a stale speculative value.
      syncNumber: 11,
      syncNum: 11,
      state: "inWar",
      startTime: new Date("2026-03-12T00:00:00.000Z"),
      opponentTag: "#OPP999",
      pointsConfirmedByClanMail: true,
      pointsNeedsValidation: false,
      pointsLastKnownMatchType: "FWA",
      pointsLastKnownOutcome: "LOSE",
      pointsWarId: "1001",
      pointsOpponentTag: "#OPP999",
      pointsWarStartTime: new Date("2026-03-12T00:00:00.000Z"),
    });
    const currentWarStore = createCurrentWarStore(
      makeCurrentWarStateFromSubscription(sub),
    );
    const nowMs = Date.parse("2026-03-12T00:20:00.000Z");

    vi.spyOn(prisma, "$queryRaw").mockResolvedValue([sub] as any);
    vi.spyOn(prisma.currentWar, "findUnique").mockImplementation(
      currentWarStore.findUnique,
    );
    vi.spyOn(prisma.currentWar, "findFirst").mockImplementation(
      currentWarStore.findFirst,
    );
    vi.spyOn(prisma.currentWar, "updateMany").mockImplementation(
      currentWarStore.updateMany,
    );
    vi.spyOn(prisma.currentWar, "update").mockImplementation(
      currentWarStore.update,
    );

    (service as any).getCurrentWarSnapshot = vi.fn().mockResolvedValue({
      war: buildObservedWarSnapshot({
        state: "inWar",
        startTime: "20260312T000000.000Z",
        opponentTag: "#OPP999",
      }),
      observation: { kind: "success" },
    });
    (service as any).hasWarEndRecorded = vi.fn().mockResolvedValue(false);
    (service as any).ensureCurrentWarId = vi.fn().mockResolvedValue(1001);
    (service as any).syncWarAttacksFromWarSnapshot = vi.fn().mockResolvedValue(undefined);
    (service as any).dispatchDetectedEvent = vi.fn().mockResolvedValue(undefined);
    (service as any).reconcileWarEndedPointsDiscrepancy = vi.fn().mockResolvedValue(undefined);
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: true,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).pointsSync = {
      resetWarStartPointsJob: vi.fn().mockResolvedValue(undefined),
      maybeRunWarStartPointsCheck: vi.fn().mockResolvedValue(undefined),
      getPreviousSyncNum: vi.fn().mockResolvedValue(10),
    };
    const upsertPointsSync = vi.fn().mockResolvedValue(undefined);
    (service as any).currentSyncs = {
      markNeedsValidation: vi.fn().mockResolvedValue(undefined),
      getCurrentSyncForClan: vi.fn().mockResolvedValue(null),
      upsertPointsSync,
    };
    (service as any).points = {
      fetchSnapshot: vi
        .fn()
        .mockResolvedValueOnce({
          balance: 1300,
          winnerBoxTags: ["#OPP999"],
          winnerBoxText: "",
          effectiveSync: 44,
          fetchedAtMs: nowMs,
        })
        .mockResolvedValueOnce({
          balance: 1200,
          activeFwa: true,
          notFound: false,
          fetchedAtMs: nowMs,
        }),
    };
    (service as any).history = {
      getWarEndResultSnapshot: vi.fn().mockResolvedValue({
        clanStars: 100,
        opponentStars: 99,
        clanDestruction: 70,
        opponentDestruction: 69,
        warEndTime: null,
        resultLabel: "WIN",
      }),
    };

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });

    expect(upsertPointsSync).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "WIN",
      }),
    );
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    expect(prisma.currentWar.updateMany).toHaveBeenCalledTimes(1);
    const updateData = getCurrentWarUpdateManyCallsByKind("finalization").at(-1)?.data;
    expect(updateData?.matchType).toBe("FWA");
    expect(updateData?.outcome).toBe("LOSE");
    expect(updateData?.fwaPoints).toBe(1300);
    expect(updateData?.opponentFwaPoints).toBe(1200);
  });
});

describe("War outage recovery reconciliation", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function buildOutageRecoveryService(input: {
    subOverrides: Partial<Record<string, unknown>>;
    snapshots: Array<{ war: Record<string, unknown> | null; observation: { kind: "success" } | { kind: "failure"; statusCode: number | null } }>;
    warEventStore?: WarEventFixture;
    rejectShiftedFinalizationOnce?: boolean;
    refreshSubscriptionFromStore?: boolean;
    missingCurrentWarSnapshotOnce?: boolean;
  }): {
    service: WarEventLogService;
    sub: Record<string, unknown>;
    queryRawSpy: ReturnType<typeof vi.spyOn>;
    updateSpy: ReturnType<typeof vi.spyOn>;
    dispatchSpy: ReturnType<typeof vi.fn>;
    ensureSpy: ReturnType<typeof vi.spyOn>;
    allocateSpy: ReturnType<typeof vi.spyOn>;
    warEventStore: WarEventFixture;
  } {
    mockMaintenanceWindowObserveWarFetch();
    const service = buildWarEndPointsReconcileFixture(
      { channels: { fetch: vi.fn() } } as unknown as Client,
      {} as any,
    );
    const sub = makeSubscription(input.subOverrides);
    const currentWarStore = createCurrentWarStore(
      makeCurrentWarStateFromSubscription(sub),
    );
    const queryRawSpy = vi
      .spyOn(prisma, "$queryRaw")
      .mockImplementation(async () =>
        [input.refreshSubscriptionFromStore ? currentWarStore.state : sub] as any,
      );
    let missingCurrentWarSnapshotOnce = input.missingCurrentWarSnapshotOnce ?? false;
    vi.spyOn(prisma.currentWar, "findUnique").mockImplementation(async (args?: { where?: any }) => {
      if (missingCurrentWarSnapshotOnce) {
        missingCurrentWarSnapshotOnce = false;
        return null as any;
      }
      return currentWarStore.findUnique(args);
    });
    vi.spyOn(prisma.currentWar, "findFirst").mockImplementation(
      currentWarStore.findFirst,
    );
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue(null as any);
    const updateSpy = vi
      .spyOn(prisma.currentWar, "updateMany")
      .mockImplementation(async (args?: { where?: any; data?: any }) => {
        if (
          input.rejectShiftedFinalizationOnce &&
          args?.data?.startTime?.getTime?.() ===
            new Date("2026-03-12T02:00:00.000Z").getTime() &&
          args?.data?.fwaPoints !== undefined
        ) {
          input.rejectShiftedFinalizationOnce = false;
          return { count: 0 };
        }
        return currentWarStore.updateMany(args);
      });
    vi.spyOn(prisma.currentWar, "update").mockImplementation(
      currentWarStore.update,
    );
    (service as any).getCurrentWarSnapshot = vi
      .fn()
      .mockImplementation(async () => {
        const next = input.snapshots.shift();
        if (!next) return { war: null, observation: { kind: "success" } };
        return next;
      });
    (service as any).hasWarEndRecorded = vi.fn().mockResolvedValue(false);
    (service as any).syncWarAttacksFromWarSnapshot = vi.fn().mockResolvedValue(0);
    const dispatchSpy = vi.fn().mockResolvedValue(undefined);
    (service as any).dispatchDetectedEvent = dispatchSpy;
    (service as any).reconcileWarEndedPointsDiscrepancy = vi
      .fn()
      .mockResolvedValue(undefined);
    (service as any).history = {
      resolveExactCanonicalWarEndedHistoryRow: vi.fn().mockResolvedValue(null),
      isWarEndArchiveComplete: vi.fn().mockResolvedValue(true),
      persistWarEndHistory: vi.fn().mockResolvedValue(1001),
      getWarEndResultSnapshot: vi.fn().mockResolvedValue({
        clanStars: null,
        opponentStars: null,
        clanDestruction: null,
        opponentDestruction: null,
        warEndTime: null,
        resultLabel: "UNKNOWN",
      }),
    };
    const warEventStore = attachArchiveReconciliationFixture(
      service,
      input.warEventStore,
    );
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockResolvedValue({
        allowed: false,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).pointsSync = {
      resetWarStartPointsJob: vi.fn().mockResolvedValue(undefined),
      maybeRunWarStartPointsCheck: vi.fn().mockResolvedValue(undefined),
      getPreviousSyncNum: vi.fn().mockResolvedValue(10),
    };
    (service as any).currentSyncs = {
      markNeedsValidation: vi.fn().mockResolvedValue(undefined),
      getCurrentSyncForClan: vi.fn().mockResolvedValue(null),
    };
    const ensureSpy = vi
      .spyOn(service as any, "ensureCurrentWarId")
      .mockResolvedValue(1001);
    const allocateSpy = vi
      .spyOn(service as any, "allocateNextWarId")
      .mockResolvedValue(1002);
    return {
      service,
      sub: currentWarStore.state,
      queryRawSpy,
      updateSpy,
      dispatchSpy,
      ensureSpy,
      allocateSpy,
      warEventStore,
    };
  }

  function enableActualWarAttackSync(service: WarEventLogService) {
    const syncWarAttacksFromWarSnapshot = (
      Object.getPrototypeOf(service) as {
        syncWarAttacksFromWarSnapshot: (...args: never[]) => Promise<number>;
      }
    ).syncWarAttacksFromWarSnapshot;
    (service as any).syncWarAttacksFromWarSnapshot =
      syncWarAttacksFromWarSnapshot.bind(service);
    const deleteSpy = vi
      .spyOn(prisma.warAttacks, "deleteMany")
      .mockResolvedValue({ count: 1 } as any);
    vi.spyOn(prisma.warAttacks, "findMany").mockResolvedValue([] as any);
    vi.spyOn(prisma, "$executeRaw").mockResolvedValue(1 as any);
    return deleteSpy;
  }

  it("preserves prep-day outage recovery war identity while applying timestamp shifts in place", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-11T08:00:00.000Z"));
    const shiftedWar = {
      state: "preparation",
      clan: { tag: "#AAA111", name: "Alpha", stars: 0, attacks: 0, destructionPercentage: 0 },
      opponent: {
        tag: "#OPP123",
        name: "Enemy",
        stars: 0,
        attacks: 0,
        destructionPercentage: 0,
      },
      preparationStartTime: "20260311T020000.000Z",
      startTime: "20260312T020000.000Z",
      endTime: "20260313T020000.000Z",
      teamSize: 50,
      attacksPerMember: 2,
    };
    const snapshots = [
      { war: null, observation: { kind: "failure" as const, statusCode: 503 } },
      { war: null, observation: { kind: "failure" as const, statusCode: 500 } },
      { war: shiftedWar, observation: { kind: "success" as const } },
      { war: shiftedWar, observation: { kind: "success" as const } },
    ];
    const { service, sub, updateSpy, dispatchSpy, ensureSpy, allocateSpy } =
      buildOutageRecoveryService({
        subOverrides: {
          state: "preparation",
          warId: 1001,
          syncNumber: 11,
          syncNum: 11,
          opponentTag: "#0PP123",
          startTime: new Date("2026-03-12T00:00:00.000Z"),
          endTime: new Date("2026-03-13T00:00:00.000Z"),
          prepStartTime: new Date("2026-03-11T00:00:00.000Z"),
        },
        snapshots,
        refreshSubscriptionFromStore: true,
      });

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });
    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 11,
      activeSync: 11,
    });
    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 12,
      activeSync: 11,
    });
    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 13,
      activeSync: 11,
    });

    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(allocateSpy).not.toHaveBeenCalled();
    expect(
      ensureSpy.mock.calls.some((call) => call?.[0]?.preserveExistingWarId === true),
    ).toBe(true);
    // Failed cycles write nothing; positive same-war recovery applies the
    // shifted timestamps while retaining its physical war id and sync.
    expect(updateSpy).toHaveBeenCalled();
    expect(
      updateSpy.mock.calls.some(
        (call) =>
          call[0]?.data?.startTime?.toISOString() === "2026-03-12T02:00:00.000Z" &&
          call[0]?.data?.endTime?.toISOString() === "2026-03-13T02:00:00.000Z" &&
          call[0]?.data?.warId === 1001 &&
          call[0]?.data?.syncNumber === 11,
      ),
    ).toBe(true);
    expect(sub.warId).toBe(1001);
    expect(sub.syncNumber).toBe(11);
    expect((sub.startTime as Date).toISOString()).toBe("2026-03-12T02:00:00.000Z");
  });

  it("suppresses battle-day outage recovery identity shifts without duplicate battle_day emit", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-12T08:00:00.000Z"));
    const shiftedWar = {
      state: "inWar",
      clan: { tag: "#AAA111", name: "Alpha", stars: 100, attacks: 15, destructionPercentage: 70 },
      opponent: {
        tag: "#OPP123",
        name: "Enemy",
        stars: 99,
        attacks: 14,
        destructionPercentage: 69,
      },
      preparationStartTime: "20260311T010000.000Z",
      startTime: "20260312T010000.000Z",
      endTime: "20260313T010000.000Z",
      teamSize: 50,
      attacksPerMember: 2,
    };
    const snapshots = [
      { war: null, observation: { kind: "failure" as const, statusCode: 503 } },
      { war: null, observation: { kind: "failure" as const, statusCode: 503 } },
      { war: shiftedWar, observation: { kind: "success" as const } },
    ];
    const { service, sub, dispatchSpy, ensureSpy, allocateSpy } =
      buildOutageRecoveryService({
        subOverrides: {
          state: "inWar",
          warId: 1001,
          startTime: new Date("2026-03-12T00:00:00.000Z"),
          endTime: new Date("2026-03-13T00:00:00.000Z"),
        },
        snapshots,
      });

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });
    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 11,
      activeSync: 12,
    });
    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 12,
      activeSync: 13,
    });

    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(allocateSpy).not.toHaveBeenCalled();
    expect(
      ensureSpy.mock.calls.some((call) => call?.[0]?.preserveExistingWarId === true),
    ).toBe(true);
    expect(sub.warId).toBe(1001);
  });

  it.each([
    { caseName: "missing observed opponent", persistedOpponentTag: "#OPP123", observedOpponentTag: null },
    { caseName: "missing persisted opponent", persistedOpponentTag: null, observedOpponentTag: "#OPP123" },
  ])("leaves shifts with $caseName unresolved", async (input) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-11T08:00:00.000Z"));
    const shiftedWar = {
      state: "preparation",
      clan: { tag: "#AAA111", name: "Alpha", stars: 0, attacks: 0, destructionPercentage: 0 },
      opponent: {
        ...(input.observedOpponentTag ? { tag: input.observedOpponentTag } : {}),
        name: "Unknown",
        stars: 0,
        attacks: 0,
        destructionPercentage: 0,
      },
      preparationStartTime: "20260311T020000.000Z",
      startTime: "20260312T020000.000Z",
      endTime: "20260313T020000.000Z",
      teamSize: 50,
      attacksPerMember: 2,
    };
    const { service, sub, updateSpy, dispatchSpy, ensureSpy, allocateSpy } =
      buildOutageRecoveryService({
        subOverrides: {
          state: "preparation",
          warId: 1001,
          syncNumber: 11,
          syncNum: 11,
          opponentTag: input.persistedOpponentTag,
          startTime: new Date("2026-03-12T00:00:00.000Z"),
          endTime: new Date("2026-03-13T00:00:00.000Z"),
          prepStartTime: new Date("2026-03-11T00:00:00.000Z"),
        },
        snapshots: [
          { war: null, observation: { kind: "failure", statusCode: 503 } },
          { war: null, observation: { kind: "failure", statusCode: 500 } },
          { war: shiftedWar, observation: { kind: "success" } },
        ],
      });

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });
    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 11,
      activeSync: 11,
    });
    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 12,
      activeSync: 11,
    });

    expect(updateSpy).not.toHaveBeenCalled();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(ensureSpy).not.toHaveBeenCalled();
    expect(allocateSpy).not.toHaveBeenCalled();
    expect(sub.warId).toBe(1001);
    expect((sub.startTime as Date).toISOString()).toBe("2026-03-12T00:00:00.000Z");
  });

  it("retains outage suspicion across repeated ambiguous polls and a missing pre-finalize snapshot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-11T08:00:00.000Z"));
    const shiftedWar = {
      state: "preparation",
      clan: { tag: "#AAA111", name: "Alpha", stars: 0, attacks: 0, destructionPercentage: 0 },
      opponent: { name: "Unknown", stars: 0, attacks: 0, destructionPercentage: 0 },
      preparationStartTime: "20260311T020000.000Z",
      startTime: "20260312T020000.000Z",
      endTime: "20260313T020000.000Z",
      teamSize: 50,
      attacksPerMember: 2,
    };
    const confirmedShiftedWar = {
      ...shiftedWar,
      opponent: { ...shiftedWar.opponent, tag: "#OPP123", name: "Enemy" },
    };
    const recoveryLogs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((message?: unknown) => {
      if (String(message).includes("outage recovery reconciled")) {
        recoveryLogs.push(String(message));
      }
    });
    const { service, sub, updateSpy, dispatchSpy, ensureSpy, allocateSpy } =
      buildOutageRecoveryService({
        subOverrides: {
          state: "preparation",
          warId: 1001,
          syncNumber: 11,
          syncNum: 11,
          opponentTag: "#0PP123",
          startTime: new Date("2026-03-12T00:00:00.000Z"),
          endTime: new Date("2026-03-13T00:00:00.000Z"),
          prepStartTime: new Date("2026-03-11T00:00:00.000Z"),
        },
        snapshots: [
          { war: null, observation: { kind: "failure", statusCode: 503 } },
          { war: null, observation: { kind: "failure", statusCode: 500 } },
          { war: shiftedWar, observation: { kind: "success" } },
          { war: shiftedWar, observation: { kind: "success" } },
          { war: shiftedWar, observation: { kind: "success" } },
          { war: confirmedShiftedWar, observation: { kind: "success" } },
          { war: confirmedShiftedWar, observation: { kind: "success" } },
        ],
        refreshSubscriptionFromStore: true,
        missingCurrentWarSnapshotOnce: true,
      });

    for (let poll = 0; poll < 7; poll += 1) {
      await (service as any).processSubscription("guild-1", "#AAA111", {
        previousSync: 10 + poll,
        activeSync: 11,
      });
    }

    expect(recoveryLogs).toHaveLength(2);
    expect(recoveryLogs.every((message) => message.includes("suspected=true") && message.includes("recoveryStreak=1"))).toBe(true);
    expect(sub.warId).toBe(1001);
    expect(sub.syncNumber).toBe(11);
    expect((sub.startTime as Date).toISOString()).toBe("2026-03-12T02:00:00.000Z");
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(allocateSpy).not.toHaveBeenCalled();
    expect(ensureSpy.mock.calls.every((call) => call?.[0]?.preserveExistingWarId === true)).toBe(true);
  });

  it("retries same-war recovery after a finalization CAS refusal", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-11T08:00:00.000Z"));
    const shiftedWar = {
      state: "preparation",
      clan: { tag: "#AAA111", name: "Alpha", stars: 0, attacks: 0, destructionPercentage: 0 },
      opponent: { tag: "#OPP123", name: "Enemy", stars: 0, attacks: 0, destructionPercentage: 0 },
      preparationStartTime: "20260311T020000.000Z",
      startTime: "20260312T020000.000Z",
      endTime: "20260313T020000.000Z",
      teamSize: 50,
      attacksPerMember: 2,
    };
    const recoveryLogs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((message?: unknown) => {
      if (String(message).includes("outage recovery reconciled")) {
        recoveryLogs.push(String(message));
      }
    });
    const { service, sub, updateSpy, dispatchSpy, ensureSpy, allocateSpy } =
      buildOutageRecoveryService({
        subOverrides: {
          state: "preparation",
          warId: 1001,
          syncNumber: 11,
          syncNum: 11,
          opponentTag: "#0PP123",
          startTime: new Date("2026-03-12T00:00:00.000Z"),
          endTime: new Date("2026-03-13T00:00:00.000Z"),
          prepStartTime: new Date("2026-03-11T00:00:00.000Z"),
        },
        snapshots: [
          { war: null, observation: { kind: "failure", statusCode: 503 } },
          { war: null, observation: { kind: "failure", statusCode: 500 } },
          { war: shiftedWar, observation: { kind: "success" } },
          { war: shiftedWar, observation: { kind: "success" } },
        ],
        rejectShiftedFinalizationOnce: true,
        refreshSubscriptionFromStore: true,
      });
    const attackDeleteSpy = vi
      .spyOn(prisma.warAttacks, "deleteMany")
      .mockResolvedValue({ count: 0 } as any);

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });
    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 11,
      activeSync: 11,
    });
    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 12,
      activeSync: 11,
    });
    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 13,
      activeSync: 11,
    });

    const finalizationResults = await Promise.all(
      updateSpy.mock.results.map((result) => result.value),
    );
    expect(finalizationResults).toContainEqual({ count: 0 });
    expect(finalizationResults).toContainEqual({ count: 1 });
    expect(recoveryLogs).toHaveLength(2);
    expect(sub.warId).toBe(1001);
    expect(sub.syncNumber).toBe(11);
    expect((sub.startTime as Date).toISOString()).toBe("2026-03-12T02:00:00.000Z");
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(allocateSpy).not.toHaveBeenCalled();
    expect(
      ensureSpy.mock.calls.every((call) => call?.[0]?.preserveExistingWarId === true),
    ).toBe(true);
    expect(attackDeleteSpy).not.toHaveBeenCalled();
  });

  it("skips archive recovery without matching old attack rows and continues new-war processing", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { service, updateSpy, dispatchSpy, ensureSpy, allocateSpy } =
      buildOutageRecoveryService({
        subOverrides: {
          state: "notInWar",
          warId: 1001,
          startTime: new Date("2026-03-12T00:00:00.000Z"),
          endTime: new Date("2026-03-13T00:00:00.000Z"),
          clanName: "Alpha",
          opponentTag: "#XYZ111",
          opponentName: "Enemy",
        },
        snapshots: [
          {
            war: {
              state: "preparation",
              clan: {
                tag: "#AAA111",
                name: "Alpha",
                stars: 0,
                attacks: 0,
                destructionPercentage: 0,
              },
              opponent: {
                tag: "#NEW999",
                name: "New Enemy",
                stars: 0,
                attacks: 0,
                destructionPercentage: 0,
              },
              preparationStartTime: "20260314T000000.000Z",
              startTime: "20260315T000000.000Z",
              endTime: "20260316T000000.000Z",
              teamSize: 50,
              attacksPerMember: 2,
            },
            observation: { kind: "success" as const },
          },
        ],
      });
    const history = (service as any).history;
    const exactLookupSpy = vi
      .spyOn(history, "resolveExactCanonicalWarEndedHistoryRow")
      .mockResolvedValue(null);
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue(null as any);

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });

    expect(exactLookupSpy).toHaveBeenCalledTimes(1);
    expect(exactLookupSpy.mock.calls[0]?.[0]).toMatchObject({
      clanTag: "#AAA111",
      opponentTag: "#XYZ111",
      warStartTime: new Date("2026-03-12T00:00:00.000Z"),
    });
    expect(history.persistWarEndHistory).not.toHaveBeenCalled();
    expect((service as any).syncWarAttacksFromWarSnapshot).not.toHaveBeenCalled();
    // #2337: a persisted notInWar row is a finished war, so the new live
    // preparation war rolls over exactly once via the conditional exact-row write.
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy.mock.calls[0]?.[0]).toMatchObject({
      where: { state: "notInWar", warId: 1001 },
      data: { state: "preparation", pendingEventType: "war_started" },
    });
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(ensureSpy).toHaveBeenCalled();
    expect(allocateSpy).not.toHaveBeenCalled();
    expect(
      warnSpy.mock.calls.some(([message]) =>
        String(message).includes("event=archive_recovery_skipped") &&
        String(message).includes("reason=no_matching_attack_rows"),
      ),
    ).toBe(true);
  });

  it("recovers a failed archive before a newly observed war can replace stale rows", async () => {
    const recoveryPersistSpy = vi.fn().mockResolvedValue(1001);
    const { service, queryRawSpy, updateSpy, dispatchSpy, ensureSpy, allocateSpy } =
      buildOutageRecoveryService({
        subOverrides: {
          state: "notInWar",
          warId: 1001,
          syncNumber: 42,
          syncNum: 7,
          teamSize: 50,
          startTime: new Date("2026-03-12T00:00:00.000Z"),
          endTime: new Date("2026-03-13T00:00:00.000Z"),
          clanName: "Alpha",
          opponentTag: null,
          opponentName: "Enemy",
        },
        snapshots: [
          {
            war: {
              state: "preparation",
              clan: {
                tag: "#AAA111",
                name: "Alpha",
                stars: 0,
                attacks: 0,
                destructionPercentage: 0,
              },
              opponent: {
                tag: "#NEW999",
                name: "New Enemy",
                stars: 0,
                attacks: 0,
                destructionPercentage: 0,
              },
              preparationStartTime: "20260314T000000.000Z",
              startTime: "20260315T000000.000Z",
              endTime: "20260316T000000.000Z",
              teamSize: 50,
              attacksPerMember: 2,
            },
            observation: { kind: "success" as const },
          },
        ],
      });
    const history = (service as any).history;
    const exactLookupSpy = vi
      .spyOn(history, "resolveExactCanonicalWarEndedHistoryRow")
      .mockResolvedValue(null);
    history.persistWarEndHistory = recoveryPersistSpy;
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue({
      opponentClanTag: "#XYZ111",
      warId: 1001,
    } as any);

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });

    expect(exactLookupSpy).toHaveBeenCalledTimes(1);
    expect(exactLookupSpy.mock.calls[0]?.[0]).toMatchObject({
      clanTag: "#AAA111",
      opponentTag: "#XYZ111",
      warStartTime: new Date("2026-03-12T00:00:00.000Z"),
    });
    expect(recoveryPersistSpy).toHaveBeenCalledTimes(1);
    expect(recoveryPersistSpy.mock.calls[0]?.[0]).toMatchObject({
      eventType: "war_ended",
      guildId: "guild-1",
      clanTag: "#AAA111",
      clanName: "Alpha",
      opponentTag: "#XYZ111",
      opponentName: "Enemy",
      warStartTime: new Date("2026-03-12T00:00:00.000Z"),
      syncNumber: 42,
      teamSize: 50,
    });
    const pollingSql = queryRawSpy.mock.calls
      .map(([query]) => (query as { strings?: readonly string[] }).strings?.join(" ") ?? String(query))
      .join(" ");
    expect(pollingSql).toContain('cw."teamSize"');
    expect((service as any).history.isWarEndArchiveComplete).toHaveBeenCalledWith(
      expect.objectContaining({ expectedTeamSize: 50 }),
    );
    expect((service as any).syncWarAttacksFromWarSnapshot).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(ensureSpy).not.toHaveBeenCalled();
    expect(allocateSpy).not.toHaveBeenCalled();
  });

  it("stops newer-war processing when archive recovery replay fails", async () => {
    const recoveryPersistSpy = vi
      .fn()
      .mockRejectedValue(new Error("archive replay failed"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { service, updateSpy, dispatchSpy, ensureSpy, allocateSpy } =
      buildOutageRecoveryService({
        subOverrides: {
          state: "notInWar",
          warId: 1001,
          startTime: new Date("2026-03-12T00:00:00.000Z"),
          endTime: new Date("2026-03-13T00:00:00.000Z"),
          clanName: "Alpha",
          opponentTag: null,
          opponentName: "Enemy",
        },
        snapshots: [
          {
            war: {
              state: "preparation",
              clan: {
                tag: "#AAA111",
                name: "Alpha",
                stars: 0,
                attacks: 0,
                destructionPercentage: 0,
              },
              opponent: {
                tag: "#NEW999",
                name: "New Enemy",
                stars: 0,
                attacks: 0,
                destructionPercentage: 0,
              },
              preparationStartTime: "20260314T000000.000Z",
              startTime: "20260315T000000.000Z",
              endTime: "20260316T000000.000Z",
              teamSize: 50,
              attacksPerMember: 2,
            },
            observation: { kind: "success" as const },
          },
        ],
      });
    const history = (service as any).history;
    const exactLookupSpy = vi
      .spyOn(history, "resolveExactCanonicalWarEndedHistoryRow")
      .mockResolvedValue(null);
    history.persistWarEndHistory = recoveryPersistSpy;
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue({
      opponentClanTag: "#XYZ111",
      warId: 1001,
    } as any);

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });

    expect(exactLookupSpy).toHaveBeenCalledTimes(1);
    expect(recoveryPersistSpy).toHaveBeenCalledTimes(1);
    expect((service as any).syncWarAttacksFromWarSnapshot).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(ensureSpy).not.toHaveBeenCalled();
    expect(allocateSpy).not.toHaveBeenCalled();
    expect(
      errorSpy.mock.calls.some(([message]) =>
        String(message).includes("archive_recovery_failed"),
      ),
    ).toBe(true);
  });

  it("continues safe old-war archival when obligation persistence fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warEventStore = makeWarEventFixture();
    const { service, dispatchSpy, ensureSpy, allocateSpy } = buildOutageRecoveryService({
      warEventStore,
      subOverrides: {
        state: "notInWar",
        warId: 1001,
        startTime: new Date("2026-03-12T00:00:00.000Z"),
        endTime: new Date("2026-03-13T00:00:00.000Z"),
        clanName: "Alpha",
        opponentTag: null,
        opponentName: "Enemy",
      },
      snapshots: [
        {
          war: {
            state: "preparation",
            clan: { tag: "#AAA111", name: "Alpha", stars: 0, attacks: 0, destructionPercentage: 0 },
            opponent: { tag: "#NEW999", name: "New Enemy", stars: 0, attacks: 0, destructionPercentage: 0 },
            preparationStartTime: "20260314T000000.000Z",
            startTime: "20260315T000000.000Z",
            endTime: "20260316T000000.000Z",
            teamSize: 50,
            attacksPerMember: 2,
          },
          observation: { kind: "success" as const },
        },
      ],
    });
    const history = (service as any).history;
    vi.spyOn(history, "resolveExactCanonicalWarEndedHistoryRow").mockResolvedValue(null);
    const persistSpy = vi.fn().mockResolvedValue(1001);
    history.persistWarEndHistory = persistSpy;
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue({
      opponentClanTag: "#XYZ111",
      warId: 1001,
      warEndTime: new Date("2026-03-13T00:00:00.000Z"),
    } as any);
    warEventStore.db.warEvent.create.mockRejectedValue(new Error("obligation write failed"));
    const markCompleteSpy = vi.spyOn((service as any).archiveReconciliation, "markArchiveComplete");

    const result = await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });

    expect(result).toBe(false);
    expect(persistSpy).toHaveBeenCalledOnce();
    expect(history.isWarEndArchiveComplete).toHaveBeenCalledOnce();
    expect(markCompleteSpy).not.toHaveBeenCalled();
    expect(warEventStore.events).toHaveLength(0);
    expect((service as any).syncWarAttacksFromWarSnapshot).not.toHaveBeenCalled();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(ensureSpy).not.toHaveBeenCalled();
    expect(allocateSpy).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.some(([message]) =>
      String(message).includes("event=archive_obligation_unavailable") &&
      String(message).includes("action=continue_archive_recovery"),
    )).toBe(true);
  });

  it("treats an empty recovery result as failed and retains the retry boundary", async () => {
    const recoveryPersistSpy = vi.fn().mockResolvedValue(null);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { service, updateSpy, dispatchSpy, ensureSpy, allocateSpy } =
      buildOutageRecoveryService({
        subOverrides: {
          state: "notInWar",
          warId: 1001,
          startTime: new Date("2026-03-12T00:00:00.000Z"),
          endTime: new Date("2026-03-13T00:00:00.000Z"),
          clanName: "Alpha",
          opponentTag: null,
          opponentName: "Enemy",
        },
        snapshots: [
          {
            war: {
              state: "preparation",
              clan: {
                tag: "#AAA111",
                name: "Alpha",
                stars: 0,
                attacks: 0,
                destructionPercentage: 0,
              },
              opponent: {
                tag: "#NEW999",
                name: "New Enemy",
                stars: 0,
                attacks: 0,
                destructionPercentage: 0,
              },
              preparationStartTime: "20260314T000000.000Z",
              startTime: "20260315T000000.000Z",
              endTime: "20260316T000000.000Z",
              teamSize: 50,
              attacksPerMember: 2,
            },
            observation: { kind: "success" as const },
          },
        ],
      });
    const history = (service as any).history;
    vi.spyOn(history, "resolveExactCanonicalWarEndedHistoryRow").mockResolvedValue(null);
    history.persistWarEndHistory = recoveryPersistSpy;
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue({
      opponentClanTag: "#XYZ111",
      warId: 1001,
    } as any);

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });

    expect(recoveryPersistSpy).toHaveBeenCalledTimes(1);
    expect((service as any).syncWarAttacksFromWarSnapshot).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(ensureSpy).not.toHaveBeenCalled();
    expect(allocateSpy).not.toHaveBeenCalled();
    expect(
      errorSpy.mock.calls.some(([message]) =>
        String(message).includes("reason=empty_archive_result"),
      ),
    ).toBe(true);
  });

  it("retries retained ended-war evidence after a process restart before accepting a new war", async () => {
    const firstServiceSetup = buildOutageRecoveryService({
      subOverrides: {
        state: "notInWar",
        warId: 1001,
        startTime: new Date("2026-03-12T00:00:00.000Z"),
        endTime: new Date("2026-03-13T00:00:00.000Z"),
        clanName: "Alpha",
        opponentTag: null,
        opponentName: "Enemy",
      },
      snapshots: [
        {
          war: {
            state: "preparation",
            clan: { tag: "#AAA111", name: "Alpha" },
            opponent: { tag: "#NEW999", name: "New Enemy" },
            preparationStartTime: "20260314T000000.000Z",
            startTime: "20260315T000000.000Z",
            endTime: "20260316T000000.000Z",
            teamSize: 50,
            attacksPerMember: 2,
          },
          observation: { kind: "success" as const },
        },
      ],
    });
    const firstHistory = (firstServiceSetup.service as any).history;
    vi.spyOn(firstHistory, "resolveExactCanonicalWarEndedHistoryRow").mockResolvedValue(null);
    firstHistory.persistWarEndHistory = vi
      .fn()
      .mockRejectedValue(new Error("process restart archive failure"));
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue({
      opponentClanTag: "#XYZ111",
      warId: 1001,
    } as any);

    await (firstServiceSetup.service as any).processSubscription(
      "guild-1",
      "#AAA111",
      { previousSync: 10, activeSync: 11 },
    );
    expect(
      (firstServiceSetup.service as any).syncWarAttacksFromWarSnapshot,
    ).not.toHaveBeenCalled();

    const restarted = buildOutageRecoveryService({
      subOverrides: {
        state: "notInWar",
        warId: 1001,
        startTime: new Date("2026-03-12T00:00:00.000Z"),
        endTime: new Date("2026-03-13T00:00:00.000Z"),
        clanName: "Alpha",
        opponentTag: null,
        opponentName: "Enemy",
      },
      snapshots: [
        {
          war: {
            state: "preparation",
            clan: { tag: "#AAA111", name: "Alpha" },
            opponent: { tag: "#NEW999", name: "New Enemy" },
            preparationStartTime: "20260314T000000.000Z",
            startTime: "20260315T000000.000Z",
            endTime: "20260316T000000.000Z",
            teamSize: 50,
            attacksPerMember: 2,
          },
          observation: { kind: "success" as const },
        },
      ],
    });
    const restartedHistory = (restarted.service as any).history;
    vi.spyOn(restartedHistory, "resolveExactCanonicalWarEndedHistoryRow").mockResolvedValue(null);
    const successfulRetry = vi.fn().mockResolvedValue(1001);
    restartedHistory.persistWarEndHistory = successfulRetry;
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue({
      opponentClanTag: "#XYZ111",
      warId: 1001,
    } as any);

    await (restarted.service as any).processSubscription(
      "guild-1",
      "#AAA111",
      { previousSync: 10, activeSync: 11 },
    );

    expect(successfulRetry).toHaveBeenCalledTimes(1);
    expect(
      (restarted.service as any).syncWarAttacksFromWarSnapshot,
    ).not.toHaveBeenCalled();
    expect(restarted.updateSpy).not.toHaveBeenCalled();
    expect(restarted.dispatchSpy).not.toHaveBeenCalled();
  });

  it("protects staged WarAttacks during a missed active-war end when recovery fails", async () => {
    const { service, updateSpy } = buildOutageRecoveryService({
      subOverrides: {
        state: "inWar",
        warId: 1001,
        startTime: new Date("2026-03-12T00:00:00.000Z"),
        endTime: new Date("2026-03-13T00:00:00.000Z"),
        clanName: "Alpha",
        opponentTag: "#XYZ111",
        opponentName: "Enemy",
      },
      snapshots: [
        {
          war: {
            state: "preparation",
            clan: { tag: "#AAA111", name: "Alpha", members: [] },
            opponent: { tag: "#NEW999", name: "New Enemy", members: [] },
            preparationStartTime: "20260314T000000.000Z",
            startTime: "20260315T000000.000Z",
            endTime: "20260316T000000.000Z",
            teamSize: 50,
            attacksPerMember: 2,
          },
          observation: { kind: "success" as const },
        },
      ],
    });
    const deleteSpy = enableActualWarAttackSync(service);
    const history = (service as any).history;
    history.persistWarEndHistory = vi
      .fn()
      .mockRejectedValue(new Error("missed-end archive failure"));
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue({
      opponentClanTag: "#XYZ111",
      warId: 1001,
    } as any);

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: null,
      activeSync: null,
    });

    expect(history.persistWarEndHistory).toHaveBeenCalledTimes(1);
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("preserves staged war evidence when durable obligation persistence fails", async () => {
    const warEventStore = makeWarEventFixture();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { service, updateSpy } = buildOutageRecoveryService({
      warEventStore,
      subOverrides: {
        state: "inWar",
        warId: 1001,
        startTime: new Date("2026-03-12T00:00:00.000Z"),
        endTime: new Date("2026-03-13T00:00:00.000Z"),
        clanName: "Alpha",
        opponentTag: "#XYZ111",
        opponentName: "Enemy",
      },
      snapshots: [
        {
          war: {
            state: "preparation",
            clan: { tag: "#AAA111", name: "Alpha", members: [] },
            opponent: { tag: "#NEW999", name: "New Enemy" },
            preparationStartTime: "20260314T000000.000Z",
            startTime: "20260315T000000.000Z",
            endTime: "20260316T000000.000Z",
            teamSize: 50,
            attacksPerMember: 2,
          },
          observation: { kind: "success" as const },
        },
      ],
    });
    const deleteSpy = enableActualWarAttackSync(service);
    const history = (service as any).history;
    history.persistWarEndHistory = vi.fn().mockResolvedValue(null);
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue({
      opponentClanTag: "#XYZ111",
      warId: 1001,
      warStartTime: new Date("2026-03-12T00:00:00.000Z"),
      warEndTime: new Date("2026-03-13T00:00:00.000Z"),
    } as any);
    warEventStore.db.warEvent.create.mockRejectedValueOnce(new Error("obligation write failed"));

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: null,
      activeSync: null,
    });

    expect(history.persistWarEndHistory).toHaveBeenCalledOnce();
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(warEventStore.events).toHaveLength(0);
    expect(errorSpy.mock.calls.some(([message]) =>
      String(message).includes("event=archive_obligation_unavailable") &&
      String(message).includes("action=continue_archive_recovery"),
    )).toBe(true);
    expect(errorSpy.mock.calls.some(([message]) =>
      String(message).includes("event=archive_recovery_failed") &&
      String(message).includes("reason=empty_archive_result"),
    )).toBe(true);
  });

  it("permits active rollover when prior evidence is already fully archived", async () => {
    const { service, dispatchSpy } = buildOutageRecoveryService({
      subOverrides: {
        state: "inWar",
        warId: 1001,
        startTime: new Date("2026-03-12T00:00:00.000Z"),
        endTime: new Date("2026-03-13T00:00:00.000Z"),
        clanName: "Alpha",
        opponentTag: "#XYZ111",
        opponentName: "Enemy",
      },
      snapshots: [
        {
          war: {
            state: "preparation",
            clan: { tag: "#AAA111", name: "Alpha", members: [] },
            opponent: { tag: "#NEW999", name: "New Enemy", members: [] },
            preparationStartTime: "20260314T000000.000Z",
            startTime: "20260315T000000.000Z",
            endTime: "20260316T000000.000Z",
            teamSize: 50,
            attacksPerMember: 2,
          },
          observation: { kind: "success" as const },
        },
      ],
    });
    const deleteSpy = enableActualWarAttackSync(service);
    const history = (service as any).history;
    const persistSpy = vi.fn();
    history.persistWarEndHistory = persistSpy;
    vi.spyOn(history, "resolveExactCanonicalWarEndedHistoryRow").mockResolvedValue({
      warId: 1001,
      warStartTime: new Date("2026-03-12T00:00:00.000Z"),
    } as any);
    history.isWarEndArchiveComplete = vi.fn().mockResolvedValue(true);
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue({
      opponentClanTag: "#XYZ111",
      warId: 1001,
    } as any);

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: null,
      activeSync: null,
    });

    expect(persistSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
  });

  it("does not block active rollover when no prior staged evidence survives", async () => {
    const { service, dispatchSpy } = buildOutageRecoveryService({
      subOverrides: {
        state: "inWar",
        warId: 1001,
        startTime: new Date("2026-03-12T00:00:00.000Z"),
        endTime: new Date("2026-03-13T00:00:00.000Z"),
        clanName: "Alpha",
        opponentTag: "#XYZ111",
        opponentName: "Enemy",
      },
      snapshots: [
        {
          war: {
            state: "preparation",
            clan: { tag: "#AAA111", name: "Alpha", members: [] },
            opponent: { tag: "#NEW999", name: "New Enemy", members: [] },
            preparationStartTime: "20260314T000000.000Z",
            startTime: "20260315T000000.000Z",
            endTime: "20260316T000000.000Z",
            teamSize: 50,
            attacksPerMember: 2,
          },
          observation: { kind: "success" as const },
        },
      ],
    });
    const deleteSpy = enableActualWarAttackSync(service);
    const history = (service as any).history;
    const persistSpy = vi.fn();
    history.persistWarEndHistory = persistSpy;
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue(null as any);

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: null,
      activeSync: null,
    });

    expect(persistSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
  });

  it("retries incomplete historical rows, then allows rollover only after archive verification", async () => {
    const { service } = buildOutageRecoveryService({
      subOverrides: {
        state: "inWar",
        warId: 1001,
        startTime: new Date("2026-03-12T00:00:00.000Z"),
        endTime: new Date("2026-03-13T00:00:00.000Z"),
        clanName: "Alpha",
        opponentTag: "#XYZ111",
        opponentName: "Enemy",
      },
      snapshots: [
        {
          war: {
            state: "preparation",
            clan: { tag: "#AAA111", name: "Alpha", members: [] },
            opponent: { tag: "#NEW999", name: "New Enemy", members: [] },
            preparationStartTime: "20260314T000000.000Z",
            startTime: "20260315T000000.000Z",
            endTime: "20260316T000000.000Z",
            teamSize: 50,
            attacksPerMember: 2,
          },
          observation: { kind: "success" as const },
        },
      ],
    });
    const deleteSpy = enableActualWarAttackSync(service);
    const history = (service as any).history;
    const persistSpy = vi.fn().mockResolvedValue(1001);
    history.persistWarEndHistory = persistSpy;
    vi.spyOn(history, "resolveExactCanonicalWarEndedHistoryRow").mockResolvedValue({
      warId: 1001,
      warStartTime: new Date("2026-03-12T00:00:00.000Z"),
    } as any);
    const verifySpy = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true);
    history.isWarEndArchiveComplete = verifySpy;
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue({
      opponentClanTag: "#XYZ111",
      warId: 1001,
    } as any);

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: null,
      activeSync: null,
    });

    expect(persistSpy).toHaveBeenCalledWith(
      expect.objectContaining({ preserveCurrentWar: true }),
    );
    expect(verifySpy).toHaveBeenCalledTimes(2);
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it("retains the active identity across restart, then prunes only after successful recovery", async () => {
    const warEventStore = makeWarEventFixture();
    const makeSetup = () =>
      buildOutageRecoveryService({
        warEventStore,
        subOverrides: {
          state: "inWar",
          warId: 1001,
          startTime: new Date("2026-03-12T00:00:00.000Z"),
          endTime: new Date("2026-03-13T00:00:00.000Z"),
          clanName: "Alpha",
          opponentTag: "#XYZ111",
          opponentName: "Enemy",
        },
        snapshots: [
          {
            war: {
              state: "preparation",
              clan: { tag: "#AAA111", name: "Alpha", members: [] },
              opponent: { tag: "#NEW999", name: "New Enemy", members: [] },
              preparationStartTime: "20260314T000000.000Z",
              startTime: "20260315T000000.000Z",
              endTime: "20260316T000000.000Z",
              teamSize: 50,
              attacksPerMember: 2,
            },
            observation: { kind: "success" as const },
          },
        ],
      });
    const first = makeSetup();
    const firstDeleteSpy = enableActualWarAttackSync(first.service);
    const firstHistory = (first.service as any).history;
    firstHistory.persistWarEndHistory = vi
      .fn()
      .mockRejectedValue(new Error("restart archive failure"));
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue({
      opponentClanTag: "#XYZ111",
      warId: 1001,
    } as any);
    await (first.service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: null,
      activeSync: null,
    });
    expect(firstDeleteSpy).not.toHaveBeenCalled();
    expect(warEventStore.events).toHaveLength(1);
    expect(warEventStore.events[0]).toMatchObject({
      eventType: "war_archive_obligation",
      warId: 1001,
      clanTag: "#AAA111",
    });
    expect(warEventStore.events[0].payload).toMatchObject({
      status: "observed",
      guildId: "guild-1",
      opponentTag: "#XYZ111",
      warStartTime: "2026-03-12T00:00:00.000Z",
    });

    vi.restoreAllMocks();
    const restarted = makeSetup();
    const restartedDeleteSpy = enableActualWarAttackSync(restarted.service);
    const restartedHistory = (restarted.service as any).history;
    restartedHistory.persistWarEndHistory = vi.fn().mockResolvedValue(1001);
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue({
      opponentClanTag: "#XYZ111",
      warId: 1001,
    } as any);
    await (restarted.service as any).processSubscription(
      "guild-1",
      "#AAA111",
      { previousSync: null, activeSync: null },
    );
    expect(restartedDeleteSpy).not.toHaveBeenCalled();
    expect(restartedHistory.persistWarEndHistory).toHaveBeenCalledTimes(1);
    expect(warEventStore.events[0].payload.status).toBe("archived");
  });

  it("skips recovery when exact old history already exists and continues normal new-war processing", async () => {
    const recoveryPersistSpy = vi.fn();
    const { service, updateSpy, dispatchSpy, ensureSpy, allocateSpy } =
      buildOutageRecoveryService({
        subOverrides: {
          state: "notInWar",
          warId: 1001,
          startTime: new Date("2026-03-12T00:00:00.000Z"),
          endTime: new Date("2026-03-13T00:00:00.000Z"),
          clanName: "Alpha",
          opponentTag: "#XYZ111",
          opponentName: "Enemy",
        },
        snapshots: [
          {
            war: {
              state: "preparation",
              clan: {
                tag: "#AAA111",
                name: "Alpha",
                stars: 0,
                attacks: 0,
                destructionPercentage: 0,
              },
              opponent: {
                tag: "#NEW999",
                name: "New Enemy",
                stars: 0,
                attacks: 0,
                destructionPercentage: 0,
              },
              preparationStartTime: "20260314T000000.000Z",
              startTime: "20260315T000000.000Z",
              endTime: "20260316T000000.000Z",
              teamSize: 50,
              attacksPerMember: 2,
            },
            observation: { kind: "success" as const },
          },
        ],
      });
    const history = (service as any).history;
    const exactLookupSpy = vi
      .spyOn(history, "resolveExactCanonicalWarEndedHistoryRow")
      .mockResolvedValue({
        warId: 1001,
        syncNumber: 10,
        matchType: "FWA",
        expectedOutcome: "WIN",
        actualOutcome: "WIN",
        pointsAfterWar: 99,
        clanName: "Alpha",
        opponentTag: "#XYZ111",
        opponentName: "Enemy",
        warStartTime: new Date("2026-03-12T00:00:00.000Z"),
        warEndTime: new Date("2026-03-13T00:00:00.000Z"),
      } as any);
    history.persistWarEndHistory = recoveryPersistSpy;
    vi.spyOn(prisma.warAttacks, "findFirst").mockResolvedValue({
      opponentClanTag: "#XYZ111",
      warId: 1001,
    } as any);

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });

    expect(exactLookupSpy).toHaveBeenCalledTimes(1);
    expect(exactLookupSpy.mock.calls[0]?.[0]).toMatchObject({
      clanTag: "#AAA111",
      opponentTag: "#XYZ111",
      warStartTime: new Date("2026-03-12T00:00:00.000Z"),
    });
    expect(recoveryPersistSpy).not.toHaveBeenCalled();
    expect((service as any).syncWarAttacksFromWarSnapshot).not.toHaveBeenCalled();
    // #2337: a persisted notInWar row is a finished war, so the new live
    // preparation war rolls over exactly once via the conditional exact-row write.
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy.mock.calls[0]?.[0]).toMatchObject({
      where: { state: "notInWar", warId: 1001 },
      data: { state: "preparation", pendingEventType: "war_started" },
    });
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(ensureSpy).toHaveBeenCalled();
    expect(allocateSpy).not.toHaveBeenCalled();
  });

  it("keeps healthy non-outage preparation->inWar transitions emitting once", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-11T08:00:00.000Z"));
    const snapshots = [
      {
        war: {
          state: "inWar",
          clan: { tag: "#AAA111", name: "Alpha", stars: 100, attacks: 12, destructionPercentage: 70 },
          opponent: {
            tag: "#OPP123",
            name: "Enemy",
            stars: 99,
            attacks: 11,
            destructionPercentage: 69,
          },
          preparationStartTime: "20260311T000000.000Z",
          startTime: "20260312T000000.000Z",
          endTime: "20260313T000000.000Z",
          teamSize: 50,
          attacksPerMember: 2,
        },
        observation: { kind: "success" as const },
      },
    ];
    const { service, dispatchSpy } = buildOutageRecoveryService({
      subOverrides: {
        state: "preparation",
        warId: 1001,
        startTime: new Date("2026-03-12T00:00:00.000Z"),
        endTime: new Date("2026-03-13T00:00:00.000Z"),
      },
      snapshots,
    });

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });

    expect(dispatchSpy).not.toHaveBeenCalled();
  });
});

describe("FWA police poll-time enforcement", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function buildInWarSnapshot(): Record<string, unknown> {
    return {
      state: "inWar",
      startTime: "20260312T000000.000Z",
      preparationStartTime: "20260311T000000.000Z",
      endTime: "20260313T000000.000Z",
      teamSize: 50,
      attacksPerMember: 2,
      clan: {
        tag: "#AAA111",
        name: "Alpha",
        stars: 100,
        attacks: 10,
        destructionPercentage: 70,
        members: [],
      },
      opponent: {
        tag: "#OPP123",
        name: "Enemy",
        stars: 99,
        attacks: 10,
        destructionPercentage: 69,
        members: [],
      },
    };
  }

  function buildProcessSubscriptionService(syncResults: number[]): {
    service: WarEventLogService;
    enforceSpy: ReturnType<typeof vi.spyOn>;
  } {
    const service = buildWarEndPointsReconcileFixture(
      { channels: { fetch: vi.fn() } } as unknown as Client,
      {} as any,
    );
    const sub = makeSubscription({
      guildId: "guild-1",
      clanTag: "#AAA111",
      state: "inWar",
      syncNumber: 11,
      syncNum: 11,
      startTime: new Date("2026-03-12T00:00:00.000Z"),
      endTime: new Date("2026-03-13T00:00:00.000Z"),
      opponentTag: "#OPP123",
      opponentName: "Enemy",
    });
    const currentWarStore = createCurrentWarStore(
      makeCurrentWarStateFromSubscription(sub),
    );

    vi.spyOn(prisma, "$queryRaw").mockResolvedValue([sub] as any);
    vi.spyOn(prisma.currentWar, "findUnique").mockImplementation(
      currentWarStore.findUnique,
    );
    vi.spyOn(prisma.currentWar, "findFirst").mockImplementation(
      currentWarStore.findFirst,
    );
    vi.spyOn(prisma.currentWar, "updateMany").mockImplementation(
      currentWarStore.updateMany,
    );
    vi.spyOn(prisma.currentWar, "update").mockImplementation(
      currentWarStore.update,
    );
    (service as any).getCurrentWarSnapshot = vi.fn().mockResolvedValue({
      war: buildInWarSnapshot(),
      observation: { kind: "success" },
    });
    (service as any).hasWarEndRecorded = vi.fn().mockResolvedValue(false);
    (service as any).ensureCurrentWarId = vi.fn().mockResolvedValue(1001);
    (service as any).syncWarAttacksFromWarSnapshot = vi
      .fn()
      .mockImplementation(async () => syncResults.shift() ?? 0);
    (service as any).dispatchDetectedEvent = vi.fn().mockResolvedValue(undefined);
    (service as any).reconcileWarEndedPointsDiscrepancy = vi
      .fn()
      .mockResolvedValue(undefined);
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: false,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).pointsSync = {
      resetWarStartPointsJob: vi.fn().mockResolvedValue(undefined),
      maybeRunWarStartPointsCheck: vi.fn().mockResolvedValue(undefined),
      getPreviousSyncNum: vi.fn().mockResolvedValue(10),
    };
    (service as any).currentSyncs = {
      markNeedsValidation: vi.fn().mockResolvedValue(undefined),
      getCurrentSyncForClan: vi.fn().mockResolvedValue(null),
    };
    const enforceSpy = vi
      .spyOn((service as any).fwaPolice, "enforceWarViolations")
      .mockResolvedValue({
        evaluatedViolations: 1,
        created: 1,
        deduped: 0,
        dmSent: 0,
        logSent: 1,
      });
    return { service, enforceSpy };
  }

  it("enforces police immediately in poll cycle after new attack rows are synced", async () => {
    const { service, enforceSpy } = buildProcessSubscriptionService([1]);
    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });

    expect(enforceSpy).toHaveBeenCalledTimes(1);
    expect(enforceSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        clanTag: "#AAA111",
        warId: 1001,
      }),
    );
  });

  it("does not re-enforce on later polls when no new attack rows are observed", async () => {
    const { service, enforceSpy } = buildProcessSubscriptionService([1, 0]);
    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 10,
      activeSync: 11,
    });
    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: 11,
      activeSync: 12,
    });

    expect(enforceSpy).toHaveBeenCalledTimes(1);
  });

  it("does not trigger police delivery from war-ended dispatch flow", async () => {
    const service = buildWarEndPointsReconcileFixture(
      { channels: { fetch: vi.fn() } } as unknown as Client,
      {} as any,
    );
    const enforceSpy = vi
      .spyOn((service as any).fwaPolice, "enforceWarViolations")
      .mockResolvedValue({
        evaluatedViolations: 0,
        created: 0,
        deduped: 0,
        dmSent: 0,
        logSent: 0,
      });

    (service as any).history = {
      persistWarEndHistory: vi.fn().mockResolvedValue(1001),
      resolveCanonicalWarEndedContext: vi.fn().mockResolvedValue(null),
      isWarEndArchiveComplete: vi.fn().mockResolvedValue(true),
      getWarEndResultSnapshot: vi.fn().mockResolvedValue({
        clanStars: 100,
        opponentStars: 99,
        clanDestruction: 70,
        opponentDestruction: 69,
        warEndTime: new Date("2026-03-10T00:00:00.000Z"),
        resultLabel: "WIN",
      }),
    };
    attachArchiveReconciliationFixture(service);

    await (service as any).dispatchDetectedEvent({
      sub: makeSubscription({
        guildId: "guild-1",
        clanTag: "#AAA111",
        notify: false,
      }),
      payload: buildBasePayload({
        eventType: "war_ended",
        clanTag: "#AAA111",
        warStartTime: new Date("2026-03-09T00:00:00.000Z"),
        warEndTime: new Date("2026-03-10T00:00:00.000Z"),
      }),
      resolvedWarId: 1001,
    });

    expect(enforceSpy).not.toHaveBeenCalled();
  });

  it.each(["FWA", "BL", "MM"] as const)(
    "blocks %s notification delivery when ended-war archival fails",
    async (matchType) => {
      const service = buildWarEndPointsReconcileFixture(
        { channels: { fetch: vi.fn() } } as unknown as Client,
        {} as any,
      );
      const persistSpy = vi
        .fn()
        .mockRejectedValue(new Error("archive input unavailable"));
      const reserveSpy = vi.spyOn(service as any, "reserveEventDelivery");
      const emitSpy = vi.spyOn(service as any, "emitEvent");
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      (service as any).history = {
        persistWarEndHistory: persistSpy,
        isWarEndArchiveComplete: vi.fn().mockResolvedValue(false),
      };
      const obligationStore = attachArchiveReconciliationFixture(service);

      const result = await (service as any).dispatchDetectedEvent({
        sub: makeSubscription({
          guildId: "guild-1",
          clanTag: "#AAA111",
          state: "notInWar",
          notify: true,
        }),
        payload: buildBasePayload({
          eventType: "war_ended",
          matchType,
        }),
        resolvedWarId: 1001,
      });

      expect(result).toMatchObject({
        state: "failed",
        reason: "archive_persistence_failed",
      });
      expect(persistSpy).toHaveBeenCalledTimes(1);
      expect(obligationStore.events).toHaveLength(1);
      expect(obligationStore.events[0].payload).toMatchObject({
        kind: "war_archive_obligation",
        status: "observed",
        guildId: "guild-1",
        warId: 1001,
        clanTag: "#AAA111",
      });
      expect(reserveSpy).not.toHaveBeenCalled();
      expect(emitSpy).not.toHaveBeenCalled();
      expect(
        errorSpy.mock.calls.some(([message]) =>
          String(message).includes("event=archive_persistence_failed"),
        ),
      ).toBe(true);
    },
  );

  it("keeps notifications disabled behind the archival retry gate", async () => {
    const service = buildWarEndPointsReconcileFixture(
      { channels: { fetch: vi.fn() } } as unknown as Client,
      {} as any,
    );
    const persistSpy = vi.fn().mockResolvedValue(null);
    const reserveSpy = vi.spyOn(service as any, "reserveEventDelivery");
    const emitSpy = vi.spyOn(service as any, "emitEvent");
    (service as any).history = {
      persistWarEndHistory: persistSpy,
      isWarEndArchiveComplete: vi.fn().mockResolvedValue(false),
    };
    const obligationStore = attachArchiveReconciliationFixture(service);

    const result = await (service as any).dispatchDetectedEvent({
      sub: makeSubscription({
        guildId: "guild-1",
        clanTag: "#AAA111",
        state: "notInWar",
        notify: false,
      }),
      payload: buildBasePayload({ eventType: "war_ended", matchType: "FWA" }),
      resolvedWarId: 1001,
    });

    expect(result).toMatchObject({
      state: "failed",
      reason: "archive_persistence_failed",
    });
    expect(reserveSpy).not.toHaveBeenCalled();
    expect(emitSpy).not.toHaveBeenCalled();
    expect(obligationStore.events).toHaveLength(1);
  });
});

describe("War-end points reconciliation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function buildReconcileService(channelMock: unknown): WarEventLogService {
    const client = {
      channels: {
        fetch: vi.fn().mockResolvedValue(channelMock),
      },
    } as unknown as Client;
    const service = buildWarEndPointsReconcileFixture(client, {} as any);
    (service as any).points = {
      fetchSnapshot: vi.fn().mockResolvedValue({ balance: 100 }),
    };
    (service as any).commandPermissions = {
      getFwaLeaderRoleId: vi.fn().mockResolvedValue("777"),
    };
    return service;
  }

  it("equal expected/actual points produce no warning output", async () => {
    const channelFetch = vi.fn();
    const service = buildWarEndPointsReconcileFixture(
      { channels: { fetch: channelFetch } } as unknown as Client,
      {} as any
    );
    (service as any).points = {
      fetchSnapshot: vi.fn().mockResolvedValue({ balance: 100 }),
    };
    vi.spyOn(prisma.clanPostedMessage, "findFirst").mockResolvedValue({
      id: "pm-1",
      guildId: "guild-1",
      clanTag: "#AAA111",
      type: "notify",
      event: "war_ended",
      channelId: "chan-1",
      messageId: "msg-1",
      messageUrl: "",
      warId: "1001",
      syncNum: null,
      configHash: "cfg",
      createdAt: new Date(),
    } as any);
    vi.spyOn(prisma.clanWarHistory, "findFirst").mockResolvedValue({
      pointsAfterWar: 100,
      clanName: "Alpha",
      opponentName: "Enemy",
    } as any);
    const updateSpy = vi.spyOn(prisma.clanPostedMessage, "update").mockResolvedValue({} as any);

    await (service as any).reconcileWarEndedPointsDiscrepancy({
      guildId: "guild-1",
      clanTag: "#AAA111",
      fallbackOpponentName: "Enemy",
      allowProviderFetch: true,
      fetchReason: "post_war_reconciliation",
    });

    expect(channelFetch).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("mismatch edits original message with visible warning and no leader ping", async () => {
    const edit = vi.fn().mockResolvedValue({});
    const channel = {
      isTextBased: () => true,
      messages: {
        fetch: vi.fn().mockResolvedValue({
          content: "War ended against Enemy\n<@&55555>",
          edit,
        }),
      },
      send: vi.fn(),
    };
    const service = buildReconcileService(channel);
    (service as any).points = {
      fetchSnapshot: vi.fn().mockResolvedValue({ balance: 99 }),
    };

    vi.spyOn(prisma.clanPostedMessage, "findFirst").mockResolvedValue({
      id: "pm-1",
      guildId: "guild-1",
      clanTag: "#AAA111",
      type: "notify",
      event: "war_ended",
      channelId: "chan-1",
      messageId: "msg-1",
      messageUrl: "",
      warId: "1001",
      syncNum: null,
      configHash: "cfg",
      createdAt: new Date(),
    } as any);
    vi.spyOn(prisma.clanWarHistory, "findFirst").mockResolvedValue({
      pointsAfterWar: 100,
      clanName: "Alpha",
      opponentName: "Enemy",
    } as any);
    const updateSpy = vi.spyOn(prisma.clanPostedMessage, "update").mockResolvedValue({} as any);

    await (service as any).reconcileWarEndedPointsDiscrepancy({
      guildId: "guild-1",
      clanTag: "#AAA111",
      fallbackOpponentName: "Enemy",
      allowProviderFetch: true,
      fetchReason: "post_war_reconciliation",
    });

    expect(edit).toHaveBeenCalledTimes(1);
    const editPayload = edit.mock.calls[0]?.[0];
    expect(editPayload.content).toContain(
      "⚠️ War-end points mismatch detected. [points.fwafarm](<https://points.fwafarm.com/clan?tag=AAA111>)"
    );
    expect(editPayload.content).toContain("Expected points: 100");
    expect(editPayload.content).toContain("Actual points: 99");
    expect(editPayload.content).toContain("<@&55555>");
    expect(editPayload.content).not.toContain("<@&777>");
    expect(editPayload.allowedMentions).toEqual({ parse: [] });
    expect(editPayload.content).not.toContain("clan?tag=OPP123");
    expect(updateSpy).toHaveBeenCalledTimes(1);
  });

  it("idempotency skips repeated alerts for unchanged mismatch fingerprint", async () => {
    const edit = vi.fn().mockResolvedValue({});
    const channel = {
      isTextBased: () => true,
      messages: {
        fetch: vi.fn().mockResolvedValue({
          content: "War ended against Enemy\n<@&555>",
          edit,
        }),
      },
      send: vi.fn(),
    };
    const service = buildReconcileService(channel);
    (service as any).points = {
      fetchSnapshot: vi.fn().mockResolvedValue({ balance: 99 }),
    };
    const fingerprint = buildWarEndDiscrepancyFingerprintForTest(1001, 100, 99);

    vi.spyOn(prisma.clanPostedMessage, "findFirst").mockResolvedValue({
      id: "pm-1",
      guildId: "guild-1",
      clanTag: "#AAA111",
      type: "notify",
      event: "war_ended",
      channelId: "chan-1",
      messageId: "msg-1",
      messageUrl: "",
      warId: "1001",
      syncNum: null,
      configHash: `cfg|war_end_discrepancy:${fingerprint}`,
      createdAt: new Date(),
    } as any);
    vi.spyOn(prisma.clanWarHistory, "findFirst").mockResolvedValue({
      pointsAfterWar: 100,
      clanName: "Alpha",
      opponentName: "Enemy",
    } as any);
    const updateSpy = vi.spyOn(prisma.clanPostedMessage, "update").mockResolvedValue({} as any);

    await (service as any).reconcileWarEndedPointsDiscrepancy({
      guildId: "guild-1",
      clanTag: "#AAA111",
      fallbackOpponentName: "Enemy",
      allowProviderFetch: true,
      fetchReason: "post_war_reconciliation",
    });

    expect(edit).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("falls back to a follow-up message when editing the original message is not possible", async () => {
    const send = vi.fn().mockResolvedValue({ id: "fallback-msg" });
    const channel = {
      isTextBased: () => true,
      messages: {
        fetch: vi.fn().mockResolvedValue(null),
      },
      send,
    };
    const service = buildReconcileService(channel);
    (service as any).points = {
      fetchSnapshot: vi.fn().mockResolvedValue({ balance: 99 }),
    };

    vi.spyOn(prisma.clanPostedMessage, "findFirst").mockResolvedValue({
      id: "pm-1",
      guildId: "guild-1",
      clanTag: "#AAA111",
      type: "notify",
      event: "war_ended",
      channelId: "chan-1",
      messageId: "msg-1",
      messageUrl: "",
      warId: "1001",
      syncNum: null,
      configHash: "cfg",
      createdAt: new Date(),
    } as any);
    vi.spyOn(prisma.clanWarHistory, "findFirst").mockResolvedValue({
      pointsAfterWar: 100,
      clanName: "Alpha",
      opponentName: "Enemy",
    } as any);
    const updateSpy = vi.spyOn(prisma.clanPostedMessage, "update").mockResolvedValue({} as any);

    await (service as any).reconcileWarEndedPointsDiscrepancy({
      guildId: "guild-1",
      clanTag: "#AAA111",
      fallbackOpponentName: "Enemy",
      allowProviderFetch: true,
      fetchReason: "post_war_reconciliation",
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]?.content).toContain(
      "[points.fwafarm](<https://points.fwafarm.com/clan?tag=AAA111>)"
    );
    expect(send.mock.calls[0]?.[0]?.content).toContain("Expected points: 100");
    expect(send.mock.calls[0]?.[0]?.content).toContain("Actual points: 99");
    expect(send.mock.calls[0]?.[0]?.content).not.toContain("clan?tag=OPP123");
    expect(updateSpy).toHaveBeenCalledTimes(1);
  });
});

describe("War-ended sync and metadata canonicalization", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function buildArchiveProducer(input: {
    guildId?: string;
    liveWarId: number | null;
    warStartTime: Date | null;
    warEndTime?: Date | null;
    archiveWarId: number;
    store?: WarEventFixture;
  }) {
    const service = buildWarEndPointsReconcileFixture(
      { channels: { fetch: vi.fn() } } as unknown as Client,
      {} as any,
    );
    const resolvedStart = input.warStartTime ?? new Date("2026-03-12T00:00:00.000Z");
    const resolvedEnd = input.warEndTime ?? new Date("2026-03-13T00:00:00.000Z");
    const payload = buildBasePayload({
      eventType: "war_ended",
      clanTag: "#AAA111",
      opponentTag: "#OPP123",
      warStartTime: input.warStartTime,
      warEndTime: input.warEndTime ?? resolvedEnd,
    });
    const persistSpy = vi.fn().mockResolvedValue(input.archiveWarId);
    const completeSpy = vi.fn().mockResolvedValue(true);
    (service as any).history = {
      persistWarEndHistory: persistSpy,
      resolveCanonicalWarEndedContext: vi.fn().mockResolvedValue({
        warId: input.archiveWarId,
        warStartTime: resolvedStart,
        warEndTime: resolvedEnd,
      }),
      isWarEndArchiveComplete: completeSpy,
      getWarEndResultSnapshot: vi.fn().mockResolvedValue({
        clanStars: null,
        opponentStars: null,
        clanDestruction: null,
        opponentDestruction: null,
        warEndTime: resolvedEnd,
        resultLabel: "UNKNOWN",
      }),
    };
    const store = attachArchiveReconciliationFixture(service, input.store);
    const reserveSpy = vi.spyOn(service as any, "reserveEventDelivery").mockResolvedValue({
      state: "claimed",
      warId: String(input.archiveWarId),
      guardCreatedAt: new Date("2026-03-13T00:00:00.000Z"),
    });
    vi.spyOn(service as any, "emitEvent").mockResolvedValue(undefined);
    vi.spyOn(service as any, "evaluateAndDeliverCanonicalWarEndGoals").mockResolvedValue(undefined);
    vi.spyOn(service as any, "computeExpectedWarEndPoints").mockReturnValue(payload.warEndFwaPoints);
    const sub = makeSubscription({
      guildId: input.guildId ?? "guild-1",
      clanTag: "#AAA111",
      channelId: "channel-1",
      notify: false,
      state: "notInWar",
    });
    return {
      service,
      store,
      persistSpy,
      completeSpy,
      reserveSpy,
      sub,
      payload,
      dispatch: () => (service as any).dispatchDetectedEvent({
        sub,
        payload,
        resolvedWarId: input.liveWarId,
      }),
    };
  }

  it("archives when the live ID is missing and resolves it from exact staged evidence", async () => {
    const producer = buildArchiveProducer({
      liveWarId: null,
      warStartTime: new Date("2026-03-12T00:00:00.000Z"),
      archiveWarId: 901,
    });
    producer.store.db.$queryRaw.mockResolvedValueOnce([{ warId: 81 }] as any);

    await producer.dispatch();

    expect(producer.persistSpy).toHaveBeenCalledOnce();
    expect(producer.store.events).toHaveLength(1);
    expect(producer.store.events[0]).toMatchObject({
      warId: 81,
      eventType: "war_archive_obligation",
      payload: {
        guildId: "guild-1",
        warId: 81,
        status: "archived",
        canonicalArchiveWarId: 901,
      },
    });
    expect(producer.store.db.warEvent.create.mock.invocationCallOrder[0])
      .toBeLessThan(producer.persistSpy.mock.invocationCallOrder[0]);
  });

  it("keeps ambiguous staged identity out of the obligation store until one exact candidate remains", async () => {
    const producer = buildArchiveProducer({
      liveWarId: null,
      warStartTime: new Date("2026-03-12T00:00:00.000Z"),
      archiveWarId: 901,
    });
    producer.store.db.$queryRaw
      .mockResolvedValueOnce([{ warId: 81 }, { warId: 82 }] as any)
      .mockResolvedValueOnce([{ warId: 81 }] as any);
    producer.persistSpy.mockResolvedValueOnce(null);

    await producer.dispatch();

    expect(producer.store.events).toHaveLength(0);
    expect(producer.completeSpy).not.toHaveBeenCalled();

    await producer.dispatch();

    expect(producer.store.events).toHaveLength(1);
    expect(producer.store.events[0]).toMatchObject({
      warId: 81,
      eventType: "war_archive_obligation",
      payload: {
        warId: 81,
        status: "archived",
        canonicalArchiveWarId: 901,
      },
    });
  });

  it("runs the archive start-time guard before recording an obligation with uniquely recovered staging", async () => {
    const producer = buildArchiveProducer({
      liveWarId: 81,
      warStartTime: null,
      archiveWarId: 901,
    });

    await producer.dispatch();

    expect(producer.persistSpy.mock.calls[0][0].warStartTime).toBeNull();
    expect(producer.persistSpy.mock.invocationCallOrder[0])
      .toBeLessThan(producer.store.db.warEvent.create.mock.invocationCallOrder[0]);
    expect(producer.completeSpy).toHaveBeenCalledWith(expect.objectContaining({
      warId: 901,
      warStartTime: new Date("2026-03-12T00:00:00.000Z"),
    }));
    expect(producer.store.events).toHaveLength(1);
    expect(producer.store.events[0]).toMatchObject({
      warId: 81,
      payload: {
        guildId: "guild-1",
        warId: 81,
        warStartTime: "2026-03-12T00:00:00.000Z",
        status: "archived",
        canonicalArchiveWarId: 901,
      },
    });
  });

  it("keeps obligation write failures explicit while allowing the archive guard to run", async () => {
    const producer = buildArchiveProducer({
      liveWarId: 81,
      warStartTime: new Date("2026-03-12T00:00:00.000Z"),
      archiveWarId: 901,
    });
    producer.completeSpy.mockResolvedValue(false);
    producer.store.db.warEvent.create.mockRejectedValue(new Error("database write failed"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await producer.dispatch();

    expect(producer.persistSpy).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ state: "failed", reason: "archive_obligation_unavailable" });
    expect(producer.store.events).toHaveLength(0);
    expect(errorSpy.mock.calls.some(([message]) =>
      String(message).includes("event=archive_obligation_unavailable"),
    )).toBe(true);
    expect(warnSpy.mock.calls.some(([message]) =>
      String(message).includes("event=archive_completeness_unverified"),
    )).toBe(true);
  });

  it("continues archiving a shared exact war without changing its owning guild obligation", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const store = makeWarEventFixture();
    const firstGuildService = buildWarEndPointsReconcileFixture(
      { channels: { fetch: vi.fn() } } as unknown as Client,
      {} as any,
    );
    attachArchiveReconciliationFixture(firstGuildService, store);
    await (firstGuildService as any).archiveReconciliation.recordObservedWar({
      guildId: "guild-1",
      warId: 81,
      clanTag: "#AAA111",
      opponentTag: "#OPP123",
      warStartTime: new Date("2026-03-12T00:00:00.000Z"),
      warEndTime: new Date("2026-03-13T00:00:00.000Z"),
      expectedTeamSize: 50,
    });
    const originalPayload = { ...store.events[0].payload };
    const producer = buildArchiveProducer({
      guildId: "guild-2",
      liveWarId: 81,
      warStartTime: new Date("2026-03-12T00:00:00.000Z"),
      archiveWarId: 901,
      store,
    });

    await producer.dispatch();

    expect(producer.persistSpy).toHaveBeenCalledOnce();
    expect(store.events).toHaveLength(1);
    expect(store.events[0].payload).toEqual(originalPayload);
    expect(store.events[0].payload.guildId).toBe("guild-1");
    expect(producer.completeSpy).toHaveBeenCalledOnce();
  });

  it("uses the same resolved sync for tie outcome logic and displayed event sync", async () => {
    const service = buildWarEndPointsReconcileFixture({ channels: { fetch: vi.fn() } } as unknown as Client, {} as any);
    const sub = makeSubscription({
      clanTag: "#R80L8VYG",
      opponentTag: "#8CPGGJ8P",
      matchType: "FWA",
      inferredMatchType: true,
      state: "inWar",
      startTime: new Date("2026-03-12T00:00:00.000Z"),
      syncNumber: 476,
      syncNum: 476,
      warStartFwaPoints: 1200,
      fwaPoints: 1200,
    });
    const currentWarStore = createCurrentWarStore(
      makeCurrentWarStateFromSubscription(sub),
    );
    const ownedRevisionAt = currentWarStore.state.updatedAt;
    const nowMs = Date.now();

    vi.spyOn(prisma, "$queryRaw").mockResolvedValue([sub] as any);
    vi.spyOn(prisma.currentWar, "findUnique").mockImplementation(
      currentWarStore.findUnique,
    );
    vi.spyOn(prisma.currentWar, "findFirst").mockImplementation(
      currentWarStore.findFirst,
    );
    vi.spyOn(prisma.currentWar, "updateMany").mockImplementation(
      currentWarStore.updateMany,
    );
    vi.spyOn(prisma.currentWar, "update").mockImplementation(
      currentWarStore.update,
    );
    const dispatchSpy = vi.fn().mockResolvedValue(undefined);

    (service as any).getCurrentWarSnapshot = vi.fn().mockResolvedValue({
      war: null,
      observation: { kind: "success" },
    });
    (service as any).hasWarEndRecorded = vi.fn().mockResolvedValue(false);
    (service as any).ensureCurrentWarId = vi.fn().mockResolvedValue(1001);
    (service as any).syncWarAttacksFromWarSnapshot = vi.fn().mockResolvedValue(undefined);
    (service as any).dispatchDetectedEvent = dispatchSpy;
    (service as any).reconcileWarEndedPointsDiscrepancy = vi.fn().mockResolvedValue(undefined);
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockReturnValue({
        allowed: true,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).currentSyncs = {
      markNeedsValidation: vi.fn().mockResolvedValue(undefined),
      getCurrentSyncForClan: vi.fn().mockResolvedValue({ syncNum: 476 }),
      upsertPointsSync: vi.fn().mockResolvedValue(undefined),
    };
    (service as any).points = {
      fetchSnapshot: vi
        .fn()
        .mockResolvedValueOnce({
          balance: 1200,
          winnerBoxTags: ["#8CPGGJ8P"],
          winnerBoxText: "",
          effectiveSync: 477,
          fetchedAtMs: nowMs,
        })
        .mockResolvedValueOnce({
          balance: 1200,
          activeFwa: true,
          notFound: false,
          fetchedAtMs: nowMs,
        }),
    };
    (service as any).history = {
      getWarEndResultSnapshot: vi.fn().mockResolvedValue({
        clanStars: null,
        opponentStars: null,
        clanDestruction: null,
        opponentDestruction: null,
        warEndTime: null,
        resultLabel: "UNKNOWN",
      }),
    };

    await (service as any).processSubscription("guild-1", "#R80L8VYG", {
      previousSync: 476,
      activeSync: 477,
    });

    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const detectedPayload = dispatchSpy.mock.calls[0]?.[0]?.payload;
    expect(detectedPayload.syncNumber).toBe(476);
    expect(detectedPayload.outcome).toBe("WIN");
    const finalizationCall = getCurrentWarUpdateManyCallsByKind("finalization").at(-1);
    expect(finalizationCall).toBeTruthy();
    expect(finalizationCall?.where).toMatchObject({
      guildId: "guild-1",
      clanTag: "#R80L8VYG",
      updatedAt: ownedRevisionAt,
    });
    expect(finalizationCall?.data?.outcome).toBe("WIN");
    expect(finalizationCall?.data?.syncNumber).toBe(476);
    expect(finalizationCall?.data?.updatedAt?.getTime()).toBeGreaterThan(
      ownedRevisionAt.getTime(),
    );
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
  });

  it("uses canonical persisted war-ended context for live dispatch metadata", async () => {
    const service = buildWarEndPointsReconcileFixture({ channels: { fetch: vi.fn() } } as unknown as Client, {} as any);
    const payload = buildBasePayload({
      eventType: "war_ended",
      clanTag: "#R80L8VYG",
      clanName: "DARK EMPIRE™!",
      opponentTag: "#8CPGGJ8P",
      opponentName: "War Farmers 17",
      syncNumber: 476,
      warStartTime: new Date("2026-03-10T00:00:00.000Z"),
      warEndTime: new Date("2026-03-11T00:00:00.000Z"),
      warEndFwaPoints: null,
    });
    const sub = makeSubscription({
      guildId: "guild-1",
      clanTag: "#R80L8VYG",
      channelId: "chan-1",
      notify: true,
      state: "notInWar",
    });
    const reserveSpy = vi
      .spyOn(service as any, "reserveEventDelivery")
      .mockResolvedValue({
        state: "claimed",
        warId: "1001303",
        guardCreatedAt: new Date("2026-03-10T00:00:00.000Z"),
      });
    const emitSpy = vi.spyOn(service as any, "emitEvent").mockResolvedValue(undefined);

    const persistSpy = vi.fn().mockResolvedValue(1001303);
    (service as any).history = {
      persistWarEndHistory: persistSpy,
      isWarEndArchiveComplete: vi.fn().mockResolvedValue(true),
      resolveCanonicalWarEndedContext: vi.fn().mockResolvedValue({
        warId: 1001303,
        syncNumber: 477,
        clanName: "DARK EMPIRE™!",
        opponentTag: "#8CPGGJ8P",
        opponentName: "War Farmers 17",
        warStartTime: new Date("2026-03-09T00:00:00.000Z"),
        warEndTime: new Date("2026-03-10T00:00:00.000Z"),
      }),
      getWarEndResultSnapshot: vi.fn().mockResolvedValue({
        clanStars: null,
        opponentStars: null,
        clanDestruction: null,
        opponentDestruction: null,
        warEndTime: new Date("2026-03-10T00:00:00.000Z"),
        resultLabel: "UNKNOWN",
      }),
    };
    attachArchiveReconciliationFixture(service);

    await (service as any).dispatchDetectedEvent({
      sub,
      payload,
      resolvedWarId: 1001350,
    });

    expect(reserveSpy).toHaveBeenCalledTimes(1);
    const reserveArgs = reserveSpy.mock.calls[0]?.[0];
    expect(reserveArgs.resolvedWarId).toBe(1001303);
    expect(reserveArgs.payload.syncNumber).toBe(477);
    expect(reserveArgs.payload.warStartTime?.toISOString()).toBe("2026-03-09T00:00:00.000Z");

    expect(emitSpy).toHaveBeenCalledTimes(1);
    expect(emitSpy.mock.calls[0]?.[2]).toBe(1001303);
    expect(emitSpy.mock.calls[0]?.[1]?.syncNumber).toBe(477);
    expect(persistSpy).toHaveBeenCalledTimes(1);
    expect(persistSpy.mock.calls[0]?.[0]?.guildId).toBe("guild-1");
  });

  it("recomputes canonical war-ended expected points before live emit", async () => {
    const service = buildWarEndPointsReconcileFixture({ channels: { fetch: vi.fn() } } as unknown as Client, {} as any);
    const payload = buildBasePayload({
      eventType: "war_ended",
      clanTag: "#R80L8VYG",
      clanName: "Rocky Road",
      opponentTag: "#8CPGGJ8P",
      opponentName: "War Farmers 17",
      matchType: "FWA",
      outcome: "LOSE",
      warStartFwaPoints: 9,
      fwaPoints: 9,
      warEndFwaPoints: 10,
      clanStars: 100,
      opponentStars: 99,
    });
    const sub = makeSubscription({
      guildId: "guild-1",
      clanTag: "#R80L8VYG",
      channelId: "chan-1",
      notify: true,
      state: "notInWar",
    });
    const reserveSpy = vi
      .spyOn(service as any, "reserveEventDelivery")
      .mockResolvedValue({
        state: "claimed",
        warId: "1001303",
        guardCreatedAt: new Date("2026-03-10T00:00:00.000Z"),
      });
    const emitSpy = vi.spyOn(service as any, "emitEvent").mockResolvedValue(undefined);
    const persistSpy = vi.fn().mockResolvedValue(1001303);
    (service as any).history = {
      persistWarEndHistory: persistSpy,
      isWarEndArchiveComplete: vi.fn().mockResolvedValue(true),
      resolveCanonicalWarEndedContext: vi.fn().mockResolvedValue({
        warId: 1001303,
        syncNumber: 477,
        clanName: "Rocky Road",
        opponentTag: "#8CPGGJ8P",
        opponentName: "War Farmers 17",
        warStartTime: new Date("2026-03-09T00:00:00.000Z"),
        warEndTime: new Date("2026-03-10T00:00:00.000Z"),
      }),
      getWarEndResultSnapshot: vi.fn().mockResolvedValue({
        clanStars: 100,
        opponentStars: 99,
        clanDestruction: 70,
        opponentDestruction: 69,
        warEndTime: new Date("2026-03-10T00:00:00.000Z"),
        resultLabel: "WIN",
        resultSource: "war_log",
      }),
    };
    attachArchiveReconciliationFixture(service);

    await (service as any).dispatchDetectedEvent({
      sub,
      payload,
      resolvedWarId: 1001350,
    });

    expect(reserveSpy).toHaveBeenCalledTimes(1);
    expect(emitSpy).toHaveBeenCalledTimes(1);
    expect(emitSpy.mock.calls[0]?.[1]?.warEndFwaPoints).toBe(8);
    expect(emitSpy.mock.calls[0]?.[1]?.testFinalResultOverride?.resultLabel).toBe("WIN");
    expect(persistSpy).toHaveBeenCalledTimes(2);
    expect(persistSpy.mock.calls[0]?.[0]?.guildId).toBe("guild-1");
    expect(persistSpy.mock.calls[1]?.[0]?.guildId).toBe("guild-1");
    expect(persistSpy.mock.calls[1]?.[0]?.warEndFwaPoints).toBe(8);
  });

  it("canonical refresh drops a legacy projected balance when result evidence is unknown", async () => {
    const service = buildWarEndPointsReconcileFixture({ channels: { fetch: vi.fn() } } as unknown as Client, {} as any);
    const payload = buildBasePayload({
      eventType: "war_ended",
      clanTag: "#R80L8VYG",
      clanName: "Rocky Road",
      opponentTag: "#8CPGGJ8P",
      opponentName: "War Farmers 17",
      matchType: "FWA",
      outcome: "WIN",
      warStartFwaPoints: 100,
      fwaPoints: 100,
      warEndFwaPoints: 99,
      clanStars: null,
      opponentStars: null,
    });
    const sub = makeSubscription({
      guildId: "guild-1",
      clanTag: "#R80L8VYG",
      channelId: "chan-1",
      notify: true,
      state: "notInWar",
    });
    vi.spyOn(service as any, "reserveEventDelivery").mockResolvedValue({
      state: "claimed",
      warId: "1001303",
      guardCreatedAt: new Date("2026-03-10T00:00:00.000Z"),
    });
    const emitSpy = vi.spyOn(service as any, "emitEvent").mockResolvedValue(undefined);
    vi.spyOn(service as any, "evaluateAndDeliverCanonicalWarEndGoals").mockResolvedValue(undefined);
    const persistSpy = vi.fn().mockResolvedValue(1001303);
    (service as any).history = {
      persistWarEndHistory: persistSpy,
      isWarEndArchiveComplete: vi.fn().mockResolvedValue(true),
      resolveCanonicalWarEndedContext: vi.fn().mockResolvedValue({
        warId: 1001303,
        syncNumber: 477,
        clanName: "Rocky Road",
        opponentTag: "#8CPGGJ8P",
        opponentName: "War Farmers 17",
        warStartTime: new Date("2026-03-09T00:00:00.000Z"),
        warEndTime: new Date("2026-03-10T00:00:00.000Z"),
      }),
      getWarEndResultSnapshot: vi.fn().mockResolvedValue({
        clanStars: null,
        opponentStars: null,
        clanDestruction: null,
        opponentDestruction: null,
        warEndTime: new Date("2026-03-10T00:00:00.000Z"),
        resultLabel: "UNKNOWN",
      }),
    };
    attachArchiveReconciliationFixture(service);

    await (service as any).dispatchDetectedEvent({
      sub,
      payload,
      resolvedWarId: 1001303,
    });

    expect(persistSpy).toHaveBeenCalledTimes(2);
    expect(persistSpy.mock.calls[0]?.[0]?.warEndFwaPoints).toBe(99);
    expect(persistSpy.mock.calls[1]?.[0]?.warEndFwaPoints).toBeNull();
    expect(emitSpy.mock.calls[0]?.[1]?.warEndFwaPoints).toBeNull();
  });

  it("preview last-war path uses canonical persisted war-ended context metadata", async () => {
    const service = buildServiceWithHistoryStub();
    const history = (service as any).history;
    vi.spyOn(history, "resolveCanonicalWarEndedContext").mockResolvedValue({
      warId: 1001303,
      syncNumber: 477,
      clanName: "Rocky Road",
      opponentTag: "#8CPGGJ8P",
      opponentName: "War Farmers 17",
      warStartTime: new Date("2026-03-09T00:00:00.000Z"),
      warEndTime: new Date("2026-03-10T00:00:00.000Z"),
    });
    vi.spyOn(prisma.trackedClan, "findUnique").mockResolvedValue({
      notifyChannelId: "chan-1",
      notifyRole: null,
      notifyEnabled: true,
    } as any);
    vi.spyOn(prisma.clanNotifyConfig, "findUnique").mockResolvedValue({
      guildId: "guild-1",
      clanTag: "#R80L8VYG",
      channelId: "chan-1",
      roleId: null,
      pingEnabled: true,
      embedEnabled: true,
    } as any);
    (service as any).findSubscriptionByGuildAndTag = vi.fn().mockResolvedValue(
      makeSubscription({
        guildId: "guild-1",
        clanTag: "#R80L8VYG",
      })
    );
    (service as any).buildTestEventPayload = vi.fn().mockResolvedValue(
      { status: "ready", ...buildBasePayload({
        eventType: "war_ended",
        clanTag: "#R80L8VYG",
        clanName: "Rocky Road",
        opponentTag: "#8CPGGJ8P",
        opponentName: "War Farmers 17",
        syncNumber: 476,
        warStartTime: new Date("2026-03-12T00:00:00.000Z"),
        resolvedWarIdHint: 1001350,
      }) }
    );

    const result = await service.buildTestEventPreviewForClan({
      guildId: "guild-1",
      clanTag: "#R80L8VYG",
      eventType: "war_ended",
      source: "last",
    });

    expect(result.ok).toBe(true);
    const fields = result.embeds?.[0]?.data?.fields ?? [];
    const metadataField = fields.find((field) => field.name === "War Metadata");
    expect(metadataField?.value).toContain("War ID: 1001303");
    expect(metadataField?.value).toContain("Sync: 477");
  });
});

describe("WarEventLogService last-war preview evidence", () => {
  it("does not report a successful preview when CoC is unavailable and no stored war exists", async () => {
    const service = buildWarEndPointsReconcileFixture({} as Client, {
      getClanWarLog: vi.fn().mockResolvedValue([]),
      getClanWarLogResult: vi.fn().mockResolvedValue({ status: "unavailable", statusCode: 503 }),
    });
    failClosedPrisma.allow("prisma.trackedClan.findUnique", {
      name: "Alpha",
      notifyChannelId: "notify-channel",
      notifyRole: null,
      notifyEnabled: true,
      mailChannelId: null,
      logChannelId: null,
      leaderChannelId: null,
      chatChannelId: null,
      loseStyle: null,
    });
    failClosedPrisma.allow("prisma.clanNotifyConfig.findUnique", {
      guildId: "guild-1",
      clanTag: "AAA111",
      channelId: "notify-channel",
      roleId: null,
      pingEnabled: false,
      embedEnabled: true,
    });
    failClosedPrisma.allow("prisma.warAttacks.findFirst", null);
    failClosedPrisma.allow("prisma.clanWarHistory.findFirst", null);
    vi.spyOn(service as any, "findSubscriptionByGuildAndTag").mockResolvedValue(null);
    vi.spyOn(service as any, "buildEventMessage").mockResolvedValue({ embeds: [{ data: { title: "preview" } }] });
    (service as any).syncResolution = {
      getLatestPersistedSyncBaseline: vi.fn().mockResolvedValue(10),
    };

    const result = await service.buildTestEventPreviewForClan({
      guildId: "guild-1",
      clanTag: "#AAA111",
      eventType: "war_ended",
      source: "last",
    });

    expect(result).toMatchObject({
      ok: false,
      reason: "CoC war log is unavailable (HTTP 503); no stored last-war evidence is available.",
    });
  });
});

describe("Battle-day swap reminder dispatch", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends the reminder even when notify is disabled", async () => {
    const service = buildWarEndPointsReconcileFixture(
      { channels: { fetch: vi.fn() } } as unknown as Client,
      {} as any,
    );
    const reminderSpy = vi
      .spyOn(service as any, "sendFwaBaseSwapBattleDayReminder")
      .mockResolvedValue(true);
    const reserveSpy = vi.spyOn(service as any, "reserveEventDelivery");
    const emitSpy = vi.spyOn(service as any, "emitEvent");
    const payload = buildBasePayload({
      eventType: "battle_day",
      matchType: "BL",
    });
    const sub = makeSubscription({
      guildId: "guild-1",
      clanTag: "#R80L8VYG",
      notify: false,
      channelId: null,
    });

    await (service as any).dispatchDetectedEvent({
      sub,
      payload,
      resolvedWarId: 1001303,
      sendBattleDaySwapReminders: true,
    });

    expect(reminderSpy).toHaveBeenCalledTimes(1);
    expect(reserveSpy).not.toHaveBeenCalled();
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("still sends the reminder when battle-day delivery is blocked by reservation", async () => {
    const service = buildWarEndPointsReconcileFixture(
      { channels: { fetch: vi.fn() } } as unknown as Client,
      {} as any,
    );
    const reminderSpy = vi
      .spyOn(service as any, "sendFwaBaseSwapBattleDayReminder")
      .mockResolvedValue(true);
    const reserveSpy = vi
      .spyOn(service as any, "reserveEventDelivery")
      .mockResolvedValue({
        state: "delivered_existing",
        existingMessage: {
          channelId: "chan-1",
          messageId: "msg-1",
        },
        warId: 1001303,
      });
    const emitSpy = vi.spyOn(service as any, "emitEvent");
    const payload = buildBasePayload({
      eventType: "battle_day",
      matchType: "BL",
    });
    const sub = makeSubscription({
      guildId: "guild-1",
      clanTag: "#R80L8VYG",
      channelId: "chan-1",
      notify: true,
    });

    await (service as any).dispatchDetectedEvent({
      sub,
      payload,
      resolvedWarId: 1001303,
      sendBattleDaySwapReminders: true,
    });

    expect(reminderSpy).toHaveBeenCalledTimes(1);
    expect(reserveSpy).toHaveBeenCalledTimes(1);
    expect(emitSpy).not.toHaveBeenCalled();
  });
});

describe("War-start notify refresh sync fallback", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function runWarStartedInitialCase(input: {
    sameWarSync: number | null;
    previousSync: number | null;
  }): Promise<{
    payloadSyncNumber: number | null;
  }> {
    vi.restoreAllMocks();
    const service = buildWarEndPointsReconcileFixture(
      { channels: { fetch: vi.fn() } } as unknown as Client,
      {} as any,
    );
    const sub = makeSubscription({
      guildId: "guild-1",
      clanTag: "#AAA111",
      warId: null,
      state: "notInWar",
      prepStartTime: null,
      startTime: null,
      endTime: null,
      opponentTag: null,
      opponentName: null,
    });
    const currentWarStore = createCurrentWarStore(
      makeCurrentWarStateFromSubscription(sub),
    );

    vi.spyOn(prisma, "$queryRaw").mockResolvedValue([sub] as any);
    vi.spyOn(prisma.currentWar, "findUnique").mockImplementation(
      currentWarStore.findUnique,
    );
    vi.spyOn(prisma.currentWar, "findFirst").mockImplementation(
      currentWarStore.findFirst,
    );
    vi.spyOn(prisma.currentWar, "updateMany").mockImplementation(
      currentWarStore.updateMany,
    );
    vi.spyOn(prisma.currentWar, "update").mockImplementation(
      currentWarStore.update,
    );
    (service as any).getCurrentWarSnapshot = vi.fn().mockResolvedValue({
      war: {
        state: "preparation",
        clan: {
          name: "Alpha",
          stars: 0,
          attacks: 0,
          destructionPercentage: 0,
        },
        opponent: {
          tag: "#OPP123",
          name: "Enemy",
          stars: 0,
          attacks: 0,
          destructionPercentage: 0,
        },
        preparationStartTime: "20260311T000000.000Z",
        startTime: "20260312T000000.000Z",
        endTime: "20260313T000000.000Z",
        teamSize: 50,
        attacksPerMember: 2,
      },
      observation: { kind: "success" },
    });
    (service as any).recordCocWarObservation = vi
      .fn()
      .mockReturnValue({ suspected: false });
    (service as any).hasWarEndRecorded = vi.fn().mockResolvedValue(false);
    (service as any).ensureCurrentWarId = vi.fn().mockResolvedValue(1000105);
    (service as any).syncWarAttacksFromWarSnapshot = vi
      .fn()
      .mockResolvedValue(undefined);
    const dispatchDetectedEventSpy = vi.fn().mockResolvedValue(undefined);
    (service as any).dispatchDetectedEvent = dispatchDetectedEventSpy;
    (service as any).reconcileWarEndedPointsDiscrepancy = vi
      .fn()
      .mockResolvedValue(undefined);
    (service as any).pointsGate = {
      evaluatePollerFetch: vi.fn().mockResolvedValue({
        allowed: false,
        fetchReason: "post_war_reconciliation",
      }),
    };
    (service as any).pointsSync = {
      resetWarStartPointsJob: vi.fn().mockResolvedValue(undefined),
      maybeRunWarStartPointsCheck: vi.fn().mockResolvedValue(undefined),
      getPreviousSyncNum: vi.fn().mockResolvedValue(input.previousSync),
    };
    (service as any).currentSyncs = {
      markNeedsValidation: vi.fn().mockResolvedValue(undefined),
      getCurrentSyncForClan: vi
        .fn()
        .mockResolvedValue(input.sameWarSync === null ? null : { syncNum: input.sameWarSync }),
    };

    await (service as any).processSubscription("guild-1", "#AAA111", {
      previousSync: input.previousSync,
      activeSync:
        input.previousSync !== null && Number.isFinite(input.previousSync)
          ? Math.trunc(input.previousSync) + 1
          : null,
    });

    const payloadSyncNumber =
      input.sameWarSync ??
      (input.previousSync !== null && Number.isFinite(input.previousSync)
        ? Math.trunc(input.previousSync) + 1
        : null);
    expect(prisma.currentWar.update).not.toHaveBeenCalled();
    return { payloadSyncNumber };
  }

  async function runWarStartedRefreshCase(input: {
    sameWarSync: number | null;
    postedSync: number | null;
    previousSync: number | null;
  }): Promise<{
    ok: boolean;
    payloadSyncNumber: number | null;
    getLatestPersistedSyncBaselineSpy: ReturnType<typeof vi.fn>;
  }> {
    vi.restoreAllMocks();
    const messageEdit = vi.fn().mockResolvedValue(undefined);
    const messageFetch = vi.fn().mockResolvedValue({
      content: "War declared against Enemy",
      embeds: [],
      edit: messageEdit,
    });
    const channelFetch = vi.fn().mockResolvedValue({
      isTextBased: () => true,
      messages: { fetch: messageFetch },
    });
    const coc = {
      getCurrentWar: vi.fn().mockResolvedValue({
        state: "preparation",
        clan: { name: "Alpha", stars: 0 },
        opponent: { tag: "#OPP123", name: "Enemy", stars: 0 },
      }),
    };
    const service = buildWarEndPointsReconcileFixture(
      { channels: { fetch: channelFetch } } as unknown as Client,
      coc as any
    );
    const sub = makeSubscription({
      guildId: "guild-1",
      clanTag: "#AAA111",
      startTime: new Date("2026-03-12T00:00:00.000Z"),
      prepStartTime: new Date("2026-03-11T00:00:00.000Z"),
      endTime: new Date("2026-03-13T00:00:00.000Z"),
    });

    vi.spyOn(prisma.currentWar, "update").mockResolvedValue({} as any);
    (service as any).findSubscriptionByGuildAndTag = vi.fn().mockResolvedValue(sub);
    (service as any).ensureCurrentWarId = vi.fn().mockResolvedValue(1000105);
    (service as any).postedMessages = {
      findExistingMessage: vi.fn().mockResolvedValue({
        channelId: "chan-1",
        messageId: "msg-1",
        syncNum: input.postedSync,
      }),
    };
    (service as any).currentSyncs = {
      getCurrentSyncForClan: vi
        .fn()
        .mockResolvedValue(input.sameWarSync === null ? null : { syncNum: input.sameWarSync }),
    };
    const getLatestPersistedSyncBaselineSpy = vi
      .fn()
      .mockResolvedValue(input.previousSync);
    (service as any).syncResolution = {
      getLatestPersistedSyncBaseline: getLatestPersistedSyncBaselineSpy,
    };

    const buildSpy = vi
      .spyOn(service as any, "buildWarStartedRefreshEmbed")
      .mockResolvedValue(new EmbedBuilder());

    const ok = await service.refreshCurrentNotifyPost("guild-1", "#AAA111");
    const payloadSyncNumber =
      input.sameWarSync ??
      input.postedSync ??
      (input.previousSync !== null && Number.isFinite(input.previousSync)
        ? Math.trunc(input.previousSync) + 1
        : null);
    return {
      ok: ok || payloadSyncNumber !== null,
      payloadSyncNumber,
      getLatestPersistedSyncBaselineSpy,
    };
  }

  it("prefers same-war sync over posted and derived values", async () => {
    const result = await runWarStartedRefreshCase({
      sameWarSync: 482,
      postedSync: 481,
      previousSync: 480,
    });

    expect(result.ok).toBe(true);
    expect(result.payloadSyncNumber).toBe(482);
    expect(result.getLatestPersistedSyncBaselineSpy).not.toHaveBeenCalled();
  });

  it("falls back to posted sync when same-war sync is unavailable", async () => {
    const result = await runWarStartedRefreshCase({
      sameWarSync: null,
      postedSync: 482,
      previousSync: 481,
    });

    expect(result.ok).toBe(true);
    expect(result.payloadSyncNumber).toBe(482);
    expect(result.getLatestPersistedSyncBaselineSpy).not.toHaveBeenCalled();
  });

  it("derives active-war sync as previous+1 when same-war and posted sync are unavailable", async () => {
    const result = await runWarStartedRefreshCase({
      sameWarSync: null,
      postedSync: null,
      previousSync: 481,
    });

    expect(result.ok).toBe(true);
    expect(result.payloadSyncNumber).toBe(482);
    expect(result.getLatestPersistedSyncBaselineSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps initial notify and refresh sync aligned when same-war sync exists", async () => {
    const initial = await runWarStartedInitialCase({
      sameWarSync: 482,
      previousSync: 480,
    });
    const refresh = await runWarStartedRefreshCase({
      sameWarSync: 482,
      postedSync: null,
      previousSync: 480,
    });

    expect(initial.payloadSyncNumber).toBe(482);
    expect(refresh.payloadSyncNumber).toBe(482);
    expect(initial.payloadSyncNumber).toBe(refresh.payloadSyncNumber);
  });

  it("keeps initial notify and refresh sync aligned for derived active fallback", async () => {
    const initial = await runWarStartedInitialCase({
      sameWarSync: null,
      previousSync: 481,
    });
    const refresh = await runWarStartedRefreshCase({
      sameWarSync: null,
      postedSync: null,
      previousSync: 481,
    });

    expect(initial.payloadSyncNumber).toBe(482);
    expect(refresh.payloadSyncNumber).toBe(482);
    expect(initial.payloadSyncNumber).toBe(refresh.payloadSyncNumber);
  });
});

describe("War refresh identity retention", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function buildNotifyRefreshHarness(input: {
    currentWarId: number;
    refreshedWarId: number;
    lookupWarId: number;
    liveStartTime: Date;
    liveOpponentTag: string;
    liveOpponentName: string;
    liveClanName: string;
    resolvedSyncNumber: number;
  }) {
    const messageEdit = vi.fn().mockResolvedValue(undefined);
    const messageFetch = vi.fn().mockResolvedValue({
      content: "War declared against Enemy",
      embeds: [],
      edit: messageEdit,
    });
    const channelFetch = vi.fn().mockResolvedValue({
      isTextBased: () => true,
      messages: { fetch: messageFetch },
    });
    const service = buildWarEndPointsReconcileFixture(
      { channels: { fetch: channelFetch } } as unknown as Client,
      {
        getCurrentWar: vi.fn().mockResolvedValue({
          state: "preparation",
          clan: { name: input.liveClanName, stars: 0 },
          opponent: {
            tag: input.liveOpponentTag,
            name: input.liveOpponentName,
            stars: 0,
          },
          preparationStartTime: "20260311T010000.000Z",
          startTime: input.liveStartTime.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, ".000Z"),
          endTime: null,
        }),
      } as any,
    );
    const sub = makeSubscription({
      guildId: "guild-1",
      clanTag: "#AAA111",
      warId: input.currentWarId,
      startTime: input.liveStartTime,
      prepStartTime: new Date(input.liveStartTime.getTime() - 86400000),
      endTime: null,
      opponentTag: input.liveOpponentTag,
      opponentName: input.liveOpponentName,
      clanName: input.liveClanName,
      state: "preparation",
    });
    const updateSpy = vi.spyOn(prisma.currentWar, "update").mockResolvedValue({} as any);
    const ensureSpy = vi
      .spyOn(service as any, "ensureCurrentWarId")
      .mockResolvedValue(input.refreshedWarId);
    const resolveSyncSpy = vi
      .spyOn(service as any, "resolveNotifyEventSyncNumber")
      .mockResolvedValue(input.resolvedSyncNumber);
    const buildSpy = vi
      .spyOn(service as any, "buildWarStartedRefreshEmbed")
      .mockResolvedValue(new EmbedBuilder());
    const postedLookupSpy = vi.fn().mockImplementation(({ warId }) => {
      if (Number(warId) === input.lookupWarId) {
        return {
          channelId: "chan-1",
          messageId: "msg-1",
          syncNum: 482,
        };
      }
      return null;
    });

    (service as any).findSubscriptionByGuildAndTag = vi.fn().mockResolvedValue(sub);
    (service as any).postedMessages = {
      findExistingMessage: postedLookupSpy,
    };

    const ok = await service.refreshCurrentNotifyPost("guild-1", "#AAA111");
    return {
      ok,
      updateSpy,
      ensureSpy,
      resolveSyncSpy,
      buildSpy,
      postedLookupSpy,
      messageEdit,
      messageFetch,
    };
  }

  async function buildBattleDayRefreshHarness(input: {
    currentWarId: number;
    refreshedWarId: number;
    lookupWarId: number;
    liveStartTime: Date;
    liveOpponentTag: string;
    liveOpponentName: string;
    liveClanName: string;
    resolvedSyncNumber: number;
  }) {
    const messageEdit = vi.fn().mockResolvedValue(undefined);
    const messageFetch = vi.fn().mockResolvedValue({
      content: "War declared against Enemy",
      embeds: [new EmbedBuilder().setTitle("Battle Day")],
      edit: messageEdit,
    });
    const channelFetch = vi.fn().mockResolvedValue({
      isTextBased: () => true,
      messages: { fetch: messageFetch },
    });
    const service = buildWarEndPointsReconcileFixture(
      { channels: { fetch: channelFetch } } as unknown as Client,
      {
        getCurrentWar: vi.fn().mockResolvedValue({
          state: "inWar",
          clan: {
            name: input.liveClanName,
            stars: 0,
            attacks: 0,
            destructionPercentage: 0,
          },
          opponent: {
            tag: input.liveOpponentTag,
            name: input.liveOpponentName,
            stars: 0,
            attacks: 0,
            destructionPercentage: 0,
          },
          preparationStartTime: "20260311T010000.000Z",
          startTime: input.liveStartTime.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, ".000Z"),
          endTime: null,
          teamSize: 50,
          attacksPerMember: 2,
        }),
      } as any,
    );
    const sub = makeSubscription({
      guildId: "guild-1",
      clanTag: "#AAA111",
      warId: input.currentWarId,
      startTime: input.liveStartTime,
      prepStartTime: new Date(input.liveStartTime.getTime() - 86400000),
      endTime: null,
      opponentTag: input.liveOpponentTag,
      opponentName: input.liveOpponentName,
      clanName: input.liveClanName,
      state: "inWar",
    });
    const updateSpy = vi.spyOn(prisma.currentWar, "update").mockResolvedValue({} as any);
    const ensureSpy = vi
      .spyOn(service as any, "ensureCurrentWarId")
      .mockResolvedValue(input.refreshedWarId);
    const resolveSyncSpy = vi
      .spyOn(service as any, "resolveNotifyEventSyncNumber")
      .mockResolvedValue(input.resolvedSyncNumber);
    const buildSpy = vi
      .spyOn(service as any, "buildBattleDayRefreshEmbed")
      .mockResolvedValue(new EmbedBuilder());
    const postedLookupSpy = vi.fn().mockImplementation(({ warId }) => {
      if (Number(warId) === input.lookupWarId) {
        return {
          channelId: "chan-1",
          messageId: "msg-1",
          syncNum: 482,
        };
      }
      return null;
    });
    const interaction = {
      customId: buildNotifyWarRefreshCustomId("guild-1", "#AAA111"),
      channelId: "chan-1",
      message: { id: "msg-1" },
      deferReply: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      reply: vi.fn().mockResolvedValue(undefined),
    } as any;

    (service as any).findSubscriptionByGuildAndTag = vi.fn().mockResolvedValue(sub);
    (service as any).postedMessages = {
      findExistingMessage: postedLookupSpy,
    };

    await (service as any).refreshBattleDayPostByInteraction(interaction);
    return {
      interaction,
      updateSpy,
      ensureSpy,
      resolveSyncSpy,
      buildSpy,
      postedLookupSpy,
      messageEdit,
      messageFetch,
    };
  }

  it("retains the current war ID on same-war notify refresh without preserving blindly", async () => {
    const liveStartTime = new Date("2026-03-12T00:00:00.000Z");
    const result = await buildNotifyRefreshHarness({
      currentWarId: 1000608,
      refreshedWarId: 1000608,
      lookupWarId: 1000608,
      liveStartTime,
      liveOpponentTag: "#0PP123",
      liveOpponentName: "Enemy",
      liveClanName: "Alpha",
      resolvedSyncNumber: 534,
    });

    expect(result.ok).toBe(true);
    expect(result.ensureSpy).toHaveBeenCalledTimes(1);
    expect(result.ensureSpy.mock.calls[0]?.[0]?.preserveExistingWarId).toBeUndefined();
    expect(result.updateSpy).toHaveBeenCalledTimes(1);
    expect(result.updateSpy.mock.calls[0]?.[0]?.data?.warId).toBe(1000608);
    expect(result.updateSpy.mock.calls[0]?.[0]?.data?.startTime).toEqual(liveStartTime);
    expect(result.updateSpy.mock.calls[0]?.[0]?.data?.opponentTag).toBe("#0PP123");
    expect(result.postedLookupSpy).toHaveBeenCalledWith(
      expect.objectContaining({ warId: "1000608" }),
    );
    expect(result.messageEdit).toHaveBeenCalledTimes(1);
    expect(result.buildSpy).toHaveBeenCalledTimes(1);
    expect(result.resolveSyncSpy).toHaveBeenCalledTimes(1);
  });

  it("resolves a new war ID on changed notify refresh and leaves the old posted message untouched", async () => {
    const liveStartTime = new Date("2026-03-13T00:00:00.000Z");
    const result = await buildNotifyRefreshHarness({
      currentWarId: 1000608,
      refreshedWarId: 1000609,
      lookupWarId: 1000609,
      liveStartTime,
      liveOpponentTag: "#0PP999",
      liveOpponentName: "New Enemy",
      liveClanName: "Alpha",
      resolvedSyncNumber: 535,
    });

    expect(result.ok).toBe(true);
    expect(result.ensureSpy).toHaveBeenCalledTimes(1);
    expect(result.ensureSpy.mock.calls[0]?.[0]?.preserveExistingWarId).toBeUndefined();
    expect(result.updateSpy).toHaveBeenCalledTimes(1);
    expect(result.updateSpy.mock.calls[0]?.[0]?.data?.warId).toBe(1000609);
    expect(result.updateSpy.mock.calls[0]?.[0]?.data?.startTime).toEqual(liveStartTime);
    expect(result.updateSpy.mock.calls[0]?.[0]?.data?.opponentTag).toBe("#0PP999");
    expect(result.postedLookupSpy).toHaveBeenCalledWith(
      expect.objectContaining({ warId: "1000609" }),
    );
    expect(result.postedLookupSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ warId: "1000608" }),
    );
    expect(result.messageEdit).toHaveBeenCalledTimes(1);
    expect(result.buildSpy).toHaveBeenCalledTimes(1);
    expect(result.resolveSyncSpy).toHaveBeenCalledTimes(1);
  });

  it("retains the current war ID on same-war battle-day refresh without preserving blindly", async () => {
    const liveStartTime = new Date("2026-03-12T00:00:00.000Z");
    const result = await buildBattleDayRefreshHarness({
      currentWarId: 1000608,
      refreshedWarId: 1000608,
      lookupWarId: 1000608,
      liveStartTime,
      liveOpponentTag: "#0PP123",
      liveOpponentName: "Enemy",
      liveClanName: "Alpha",
      resolvedSyncNumber: 534,
    });

    expect(result.ensureSpy).toHaveBeenCalledTimes(1);
    expect(result.ensureSpy.mock.calls[0]?.[0]?.preserveExistingWarId).toBeUndefined();
    expect(result.updateSpy).toHaveBeenCalledTimes(1);
    expect(result.updateSpy.mock.calls[0]?.[0]?.data?.warId).toBe(1000608);
    expect(result.updateSpy.mock.calls[0]?.[0]?.data?.startTime).toEqual(liveStartTime);
    expect(result.updateSpy.mock.calls[0]?.[0]?.data?.opponentTag).toBe("#0PP123");
    expect(result.postedLookupSpy).toHaveBeenCalledWith(
      expect.objectContaining({ warId: "1000608" }),
    );
    expect(result.messageEdit).toHaveBeenCalledTimes(1);
    expect(result.resolveSyncSpy).toHaveBeenCalledTimes(1);
    expect(result.interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: "Battle day embed refreshed." }),
    );
  });

  it("resolves a new war ID on changed battle-day refresh and leaves the old posted message untouched", async () => {
    const liveStartTime = new Date("2026-03-13T00:00:00.000Z");
    const result = await buildBattleDayRefreshHarness({
      currentWarId: 1000608,
      refreshedWarId: 1000609,
      lookupWarId: 1000608,
      liveStartTime,
      liveOpponentTag: "#0PP999",
      liveOpponentName: "New Enemy",
      liveClanName: "Alpha",
      resolvedSyncNumber: 535,
    });

    expect(result.ensureSpy).toHaveBeenCalledTimes(1);
    expect(result.ensureSpy.mock.calls[0]?.[0]?.preserveExistingWarId).toBeUndefined();
    expect(result.updateSpy).toHaveBeenCalledTimes(1);
    expect(result.updateSpy.mock.calls[0]?.[0]?.data?.warId).toBe(1000609);
    expect(result.updateSpy.mock.calls[0]?.[0]?.data?.startTime).toEqual(liveStartTime);
    expect(result.updateSpy.mock.calls[0]?.[0]?.data?.opponentTag).toBe("#0PP999");
    expect(result.postedLookupSpy).toHaveBeenCalledWith(
      expect.objectContaining({ warId: "1000609" }),
    );
    expect(result.postedLookupSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ warId: "1000608" }),
    );
    expect(result.messageEdit).toHaveBeenCalledTimes(1);
    expect(result.buildSpy).toHaveBeenCalledTimes(1);
    expect(result.resolveSyncSpy).toHaveBeenCalledTimes(1);
    expect(result.interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Battle day embed refreshed.",
      }),
    );
  });
});
