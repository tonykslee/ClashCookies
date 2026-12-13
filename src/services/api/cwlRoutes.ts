import {
  buildCwlParticipantsResponse,
  buildCwlRotationResponse,
  buildCwlRoundResponse,
  parseCwlParticipantsQuery,
  parseCwlRotationQuery,
} from "./cwlResource";
import { assertQueryParams } from "./pagination";
import type { MemberRestrictedRoute } from "./rosterRoutes";

const CWL_CLAN_PATH = /^\/api\/v1\/cwl\/clans\/([A-Za-z0-9]{1,15})\/(rotation|round|participants)$/;

/** Purpose: recognize the member-restricted CWL paths without normalizing or decoding them. */
export function matchCwlRoute(pathname: string): MemberRestrictedRoute | null {
  const match = CWL_CLAN_PATH.exec(pathname);
  if (!match) return null;
  const [, tag, resource] = match;
  if (resource === "rotation") {
    return {
      name: "cwl_rotation",
      disclosure: "cwl",
      prepare(params) {
        const query = parseCwlRotationQuery(params, tag);
        return (now) => buildCwlRotationResponse(query, now);
      },
    };
  }
  if (resource === "participants") {
    return {
      name: "cwl_participants",
      disclosure: "cwl",
      prepare(params) {
        const query = parseCwlParticipantsQuery(params, tag);
        return (now) => buildCwlParticipantsResponse(query, now);
      },
    };
  }
  return {
    name: "cwl_round",
    disclosure: "cwl",
    prepare(params) {
      assertQueryParams(params, []);
      return (now) => buildCwlRoundResponse(tag, now);
    },
  };
}
