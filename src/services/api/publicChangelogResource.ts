import { prisma } from "../../prisma";

export const PUBLIC_CHANGELOG_PATH = "/api/v1/changelog";
export const PUBLIC_CHANGELOG_LIMIT = 100;

export type PublicChangelogReader = () => Promise<Array<{
  id: string;
  title: string;
  body: string;
  productionSha: string;
  publishedAt: Date;
}>>;

export async function readPublicChangelog(): Promise<Awaited<ReturnType<PublicChangelogReader>>> {
  return prisma.publicReleaseNote.findMany({
    select: { id: true, title: true, body: true, productionSha: true, publishedAt: true },
    orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
    take: PUBLIC_CHANGELOG_LIMIT,
  });
}

/** Selects only published public fields; drafts, delivery internals and verification evidence never cross this boundary. */
export async function buildPublicChangelogResponse(reader: PublicChangelogReader = readPublicChangelog) {
  const rows = await reader();
  return {
    updates: rows.map(({ id, title, body, productionSha, publishedAt }) => ({
      id,
      title,
      body,
      productionSha,
      publishedAt: publishedAt.toISOString(),
    })),
  };
}
