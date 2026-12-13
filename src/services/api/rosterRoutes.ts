import { buildClanMembersResponse } from "./clanResource";
import { assertQueryParams } from "./pagination";
import {
  buildRosterDetailResponse,
  buildRosterDirectoryResponse,
  parseRosterDetailQuery,
  parseRosterDirectoryQuery,
} from "./rosterResource";

const CLAN_MEMBERS_PATH = /^\/api\/v1\/clans\/([A-Za-z0-9]{1,15})\/members$/;
const ROSTERS_PATH = "/api/v1/rosters";
const ROSTER_DETAIL_PATH = /^\/api\/v1\/rosters\/([A-Za-z0-9_-]{1,64})$/;

export type MemberRestrictedRoute = {
  name: "clan_members" | "rosters" | "roster_detail" | "cwl_rotation" | "cwl_round" | "cwl_participants";
  /** Which owner-approved role allowlist opens this route. */
  disclosure: "roster" | "cwl";
  /** Purpose: validate the query and return the deferred read for one authorized member. */
  prepare(params: URLSearchParams, guildId: string): (now: Date) => Promise<unknown>;
};

/** Purpose: recognize the member-restricted roster paths without normalizing or decoding them. */
export function matchRosterRoute(pathname: string): MemberRestrictedRoute | null {
  if (pathname === ROSTERS_PATH) {
    return {
      name: "rosters",
      disclosure: "roster",
      prepare(params, guildId) {
        const query = parseRosterDirectoryQuery(params, guildId);
        return (now) => buildRosterDirectoryResponse(query, now);
      },
    };
  }
  const clan = CLAN_MEMBERS_PATH.exec(pathname);
  if (clan) {
    return {
      name: "clan_members",
      disclosure: "roster",
      prepare(params) {
        assertQueryParams(params, []);
        return (now) => buildClanMembersResponse(clan[1], now);
      },
    };
  }
  const roster = ROSTER_DETAIL_PATH.exec(pathname);
  if (roster) {
    return {
      name: "roster_detail",
      disclosure: "roster",
      prepare(params, guildId) {
        const query = parseRosterDetailQuery(params, guildId, roster[1]);
        return (now) => buildRosterDetailResponse(query, now);
      },
    };
  }
  return null;
}
