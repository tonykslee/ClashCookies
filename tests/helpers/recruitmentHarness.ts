/** Purpose: an opened recruitment-enabled ticket whose channel behaves like Discord's for messages. */
import { Collection } from "discord.js";
import { vi } from "vitest";
import {
  TicketRecruitmentService,
  type RecruitmentDeps,
} from "../../src/services/tickets/TicketRecruitmentService";
import { BOT_ID } from "./ticketFakes";
import { OPENER, arrange, chatMessage, refused, DEV } from "./ticketHarness";

export const ACCOUNT_A = "#PYLQGRJC";
export const ACCOUNT_B = "#QGRJCUV0";
export const PNG_URL = "https://cdn.discordapp.com/attachments/1/2/base.png";

/** Purpose: build the harness, a recruitment service over the same fake database, and fakes for its collaborators. */
export async function arrangeRecruitment(overrides: Partial<RecruitmentDeps> = {}) {
  const base = await arrange();
  const { db, channel, guild, messages } = base;
  db.tables.type[0].recruitmentEnabled = true;
  channel.client = { user: { id: BOT_ID } };

  const original = channel.messages.fetch;
  channel.messages.fetch = vi.fn(async (arg: any) => {
    if (typeof arg === "string") {
      const found = messages.find((message: any) => message.id === arg);
      if (!found) throw refused(10008, 404);
      return found;
    }
    if (arg && arg.after === undefined && arg.message === undefined) {
      let list = [...messages].sort((a: any, b: any) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1));
      if (arg.before) list = list.filter((message: any) => BigInt(message.id) < BigInt(arg.before));
      return new Collection(list.slice(0, arg.limit).map((message: any) => [message.id, message]));
    }
    return original(arg);
  });
  channel.send = vi.fn(async (payload: any) => {
    const message: any = chatMessage(payload.content ?? "", {
      author: { id: BOT_ID, username: "Dusk" },
      embeds: (payload.embeds ?? []).map((embed: any) => (embed.toJSON ? embed.toJSON() : embed)),
      attachments: new Collection((payload.files ?? []).map((file: any) => [file.name, { name: file.name }])),
      payload,
    });
    message.delete = vi.fn(async () => {
      const index = messages.indexOf(message);
      if (index < 0) throw refused(10008, 404);
      messages.splice(index, 1);
    });
    message.edit = vi.fn(async (next: any) => {
      message.embeds = (next.embeds ?? []).map((embed: any) => (embed.toJSON ? embed.toJSON() : embed));
      message.payload = next;
      return message;
    });
    messages.push(message);
    return message;
  });

  let links = [
    { playerTag: ACCOUNT_A, playerName: "Alpha", verified: true, revoked: false },
    { playerTag: ACCOUNT_B, playerName: "Beta", verified: false, revoked: false },
  ];
  const deps: RecruitmentDeps = {
    listLinks: vi.fn(async () => links),
    loadEffectiveWeight: vi.fn(async () => ({ effectiveWeight: null, effectiveSource: null })),
    commitWeight: vi.fn(async () => ({ ok: true as const, outcome: "created" as const })),
    now: () => new Date(),
    ...overrides,
  };
  const fetchImage = vi.fn(async () => Buffer.from("png-bytes"));
  const recruitment = new TicketRecruitmentService(db, DEV, deps, fetchImage);
  const ctx = async (userId = OPENER) =>
    recruitment.requireApplicant({ guild, ticketId: base.ticket.id, userId, channelId: channel.id });
  const staff = async (userId: string) =>
    recruitment.requireStaff({ guild, ticketId: base.ticket.id, userId, channelId: channel.id });
  const attachment = { url: PNG_URL, name: "base.png", contentType: "image/png", size: 1000 };
  return {
    ...base,
    recruitment,
    deps,
    fetchImage,
    ctx,
    staff,
    attachment,
    setLinks: (next: typeof links) => {
      links = next;
    },
    cocService: { getPlayerRaw: vi.fn() } as any,
    /** Purpose: select both accounts and give each a weight and a base, ready for review. */
    async prepare() {
      const applicant = await ctx();
      await recruitment.selectAccounts(applicant, [ACCOUNT_A]);
      await recruitment.submitWeight(applicant, ACCOUNT_A, "135k");
      const copy = await recruitment.relayEvidence(channel, attachment, {
        number: base.ticket.number,
        playerTag: ACCOUNT_A,
        revision: 1,
      });
      await recruitment.submitBase(applicant, ACCOUNT_A, { channelId: channel.id, messageId: copy.id });
      return applicant;
    },
  };
}
