import { prisma } from "../prisma";
import {
  AUTOMATIC_PRODUCTION_DEPLOYMENT_WORKFLOW_PATH,
  fetchCuratedReleaseHighlightsForDeployment,
  fetchVerifiedAutomaticDeploymentRuns,
  type GitHubFetch,
  type VerifiedAutomaticDeployment,
} from "./ReleaseNoteVerifiedDeployment";
import { isReleaseAnnouncementEnabled, ReleaseAnnouncementError } from "./ReleaseAnnouncementService";

const CURSOR_SOURCE = "automatic-production-deployment";
const MAX_NEW_ACTIVATIONS_PER_CHECK = 10;
const MAX_CURATED_COPY_CHARS = 3_600;

/** Confirms a duplicate run identity still has exactly the evidence originally observed. */
function activationMatchesStored(
  incoming: VerifiedAutomaticDeployment & { curatedHighlights: string | null; ownerDiscordUserId: string },
  stored: {
    activationId: string; workflowRunId: string; workflowRunAttempt: number; workflowPath: string;
    productionSha: string; verifiedAt: Date; verificationEvidence: string; curatedHighlights: string | null;
    ownerDiscordUserId: string;
  },
): boolean {
  return stored.activationId === incoming.activationId && stored.workflowRunId === incoming.workflowRunId &&
    stored.workflowRunAttempt === incoming.workflowRunAttempt && stored.workflowPath === AUTOMATIC_PRODUCTION_DEPLOYMENT_WORKFLOW_PATH &&
    stored.productionSha === incoming.productionSha && stored.verifiedAt.getTime() === incoming.verifiedAt.getTime() &&
    stored.verificationEvidence === incoming.verificationEvidence && stored.curatedHighlights === incoming.curatedHighlights &&
    stored.ownerDiscordUserId === incoming.ownerDiscordUserId;
}

/** Persist successful exact auto-deploy runs once; this path never sends a public announcement. */
export async function syncVerifiedAutomaticProductionDeployments(input: {
  now?: Date;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: GitHubFetch;
}) {
  const env = input.env ?? process.env;
  const ownerDiscordUserId = env.DUSK_PLATFORM_OWNER_ID ?? "";
  if (!isReleaseAnnouncementEnabled(env)) return { status: "disabled" as const, imported: 0, pendingCopy: 0 };
  if (!ownerDiscordUserId) throw new ReleaseAnnouncementError("The platform owner must be configured before verified activation intake can run.");
  const now = input.now ?? new Date();
  const cursor = await prisma.releaseNoteVerifiedActivationCursor.upsert({
    where: { source: CURSOR_SOURCE },
    create: { source: CURSOR_SOURCE },
    update: {},
  });
  const known = await prisma.releaseNoteVerifiedActivation.findMany({
    select: { workflowRunId: true, workflowRunAttempt: true },
    orderBy: [{ verifiedAt: "desc" }, { workflowRunId: "desc" }],
    take: 100,
  });
  const knownRunIdentities = new Set(known.map((run) => `${run.workflowRunId}:${run.workflowRunAttempt}`));
  const activations = await fetchVerifiedAutomaticDeploymentRuns({
    after: cursor.firstSeenAt,
    now,
    knownRunIdentities,
    fetchImpl: input.fetchImpl,
  });
  if (activations.length === 0) return { status: "current" as const, imported: 0, pendingCopy: 0 };
  if (activations.length > MAX_NEW_ACTIVATIONS_PER_CHECK) {
    throw new ReleaseAnnouncementError("More new verified deployments were found than the bounded intake can process. No activation was stored; owner reconciliation is required.");
  }

  const data = await Promise.all(activations.map(async (activation) => {
    const highlights = await fetchCuratedReleaseHighlightsForDeployment(activation.productionSha, input.fetchImpl);
    const copy = highlights.join("\n\n").slice(0, MAX_CURATED_COPY_CHARS).trim() || null;
    return { ...activation, curatedHighlights: copy, ownerDiscordUserId };
  }));
  const createdAt = await prisma.$transaction(async (tx) => {
    const created = await tx.releaseNoteVerifiedActivation.createMany({
      data: data.map((activation) => ({
        activationId: activation.activationId,
        workflowRunId: activation.workflowRunId,
        workflowRunAttempt: activation.workflowRunAttempt,
        workflowPath: AUTOMATIC_PRODUCTION_DEPLOYMENT_WORKFLOW_PATH,
        productionSha: activation.productionSha,
        verifiedAt: activation.verifiedAt,
        verificationEvidence: activation.verificationEvidence,
        curatedHighlights: activation.curatedHighlights,
        ownerDiscordUserId: activation.ownerDiscordUserId,
      })),
      skipDuplicates: true,
    });
    const persisted = await tx.releaseNoteVerifiedActivation.findMany({
      where: { workflowRunId: { in: data.map((activation) => activation.workflowRunId) } },
    });
    for (const activation of data) {
      const stored = persisted.find((row) => row.workflowRunId === activation.workflowRunId && row.workflowRunAttempt === activation.workflowRunAttempt);
      if (!stored || !activationMatchesStored(activation, stored)) {
        throw new ReleaseAnnouncementError("An existing verified activation conflicts with the exact GitHub run evidence. Nothing was adopted.");
      }
    }
    return { created: created.count, persisted };
  });
  return {
    status: createdAt.created > 0 ? "imported" as const : "current" as const,
    imported: createdAt.created,
    pendingCopy: createdAt.persisted.filter((row) => !row.curatedHighlights?.trim()).length,
  };
}
