import {
  computeFwaWarMembersRosterFingerprint,
  FWA_WAR_MEMBERS_EVIDENCE_SCHEMA_VERSION,
  FWA_WAR_MEMBERS_OBSERVATION_SCHEMA_VERSION,
  FWA_WAR_MEMBERS_UNKNOWN_SOURCE_AUTHORITY,
} from "../../src/services/fwa-feeds/FwaWarMembersObservationService";
import { FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION } from "../../src/services/fwa-feeds/FwaWarMembersSourceEvidence";

const evaluationAt = new Date("2026-11-21T00:00:00.000Z");
const eraPolicy = {
  policyId: "fwa-native-current-era",
  policyVersion: "explicit-window-v1",
  eraStartIso: "2026-10-22T00:00:00.000Z",
  eraEndIso: "2026-11-22T00:00:00.000Z",
};

/** Purpose: the fingerprint capture would have stored for these members. */
function rosterFingerprint(
  clanTag: string,
  members: readonly { playerTag: string; position: number | null; townHall: number | null; rawWeight: number | null }[],
): string {
  return computeFwaWarMembersRosterFingerprint(
    clanTag,
    members.map((member) => ({ ...member, weight: member.rawWeight })),
  );
}

/** Purpose: one clean retained 50-player observation, ten minutes before the cutoff. */
function observation(clanTag: string, weight: (index: number) => number) {
  const id = `${clanTag}-observation`;
  const at = new Date(evaluationAt.getTime() - 10 * 60_000);
  const members = Array.from({ length: 50 }, (_, index) => ({
    observationId: id,
    playerTag: `#PLAYER${index + 1}`,
    position: index + 1,
    townHall: 17,
    rawWeight: weight(index),
  }));
  return {
    id,
    clanTag,
    sourceContractVersion: FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION,
    observationSchemaVersion: FWA_WAR_MEMBERS_OBSERVATION_SCHEMA_VERSION,
    sourceWarNo: 1,
    firstObservedAt: at,
    observedAt: at,
    ingestedAt: at,
    rosterFingerprint: rosterFingerprint(clanTag, members),
    members,
    qualityEvidence: [{
      id: `${id}-evidence`,
      observationId: id,
      evidenceSchemaVersion: FWA_WAR_MEMBERS_EVIDENCE_SCHEMA_VERSION,
      sourceContractVersion: FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION,
      sourceWarNo: 1,
      firstObservedAt: at,
      observedAt: at,
      ingestedAt: at,
      sourceQualityFingerprint: `${id}-quality`,
      structuralStatus: "VERIFIED",
      rosterCompletenessStatus: "VERIFIED",
      weightStatus: "VERIFIED",
      sourceAuthorityStatus: FWA_WAR_MEMBERS_UNKNOWN_SOURCE_AUTHORITY,
      sourceQualityReasonCodes: ["source_authority_unknown_unverified"],
    }],
  };
}

export const fwaWarMembersFixtureDefaults = { evaluationAt, eraPolicy, observation, rosterFingerprint };
