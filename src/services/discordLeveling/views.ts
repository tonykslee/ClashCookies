import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  escapeMarkdown,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  SeparatorBuilder,
  TextDisplayBuilder,
} from "discord.js";
import { levelThreshold } from "./levelCurve";

/**
 * Pure Components V2 views for L4. L5 supplies all current service values and the official coin bytes.
 * Every reply is ephemeral. Before dispatching a control, the handler must compare both IDs parsed
 * from its custom ID with the interaction's guild/member, then reload state and fail closed on errors.
 * This module does not enroll, read services, settle currency, or register commands.
 */

const COLORS = { moonlit: 0x8174c7, held: 0x9a6a9d, unavailable: 0x777b8a } as const;
const text = (content: string) => new TextDisplayBuilder().setContent(content.slice(0, 3000));

export type DiscordLevelViewContext = { guildId: string; ownerId: string };
export type DiscordLevelViewAction = "open" | "list";

export type DiscordLevelViewArtwork = { filename: string; data: Buffer };

export type DiscordLevelProgressViewModel = {
  context: DiscordLevelViewContext;
  status: "available";
  level: number;
  totalXp: bigint;
  progressXp: bigint;
  nextLevelXp: bigint;
  enrollment: "enrolled" | "not-enrolled";
  leaderboard:
    | { status: "disabled" }
    | { status: "unavailable"; reason: string }
    | { status: "available"; entries: Array<{ rank: number; displayName: string; level: number; totalXp: bigint }> };
} | {
  context: DiscordLevelViewContext;
  status: "unavailable";
  reason: string;
};

export type DiscordLevelEarnViewModel = {
  context: DiscordLevelViewContext;
  coinArt: DiscordLevelViewArtwork;
  leveling:
    | { status: "enabled"; cooldownSeconds: number; curveLabel: string }
    | { status: "disabled" | "unavailable"; explanation: string };
  presents:
    | { status: "enabled"; enrolled: boolean; rewardMin: number; rewardMax: number; issuedThisWeek: number; weeklyCap: number; weekStart: Date }
    | { status: "disabled" | "unavailable"; explanation: string };
  earningHold: boolean;
};

export type DiscordLevelPresentInventoryViewModel = {
  context: DiscordLevelViewContext;
  coinArt: DiscordLevelViewArtwork;
  earningHold: boolean;
  issuedThisWeek: number;
  weeklyCap: number;
  weekStart: Date;
  presents: Array<
    | { id: string; level: number; state: "unopened"; issuedAt: Date }
    | { id: string; level: number; state: "pending" }
    | { id: string; level: number; state: "opened"; issuedAt: Date; openedAt: Date; reward: number }
  >;
  presentArtwork?: DiscordLevelViewArtwork;
};

type DiscordLevelOpenedViewModel = {
  context: DiscordLevelViewContext;
  coinArt: DiscordLevelViewArtwork;
  level: number;
  reward: number;
  balanceBefore: number;
  balanceAfter: number;
  backControlId: string;
};

/** Purpose: create a compact, owner- and guild-bound custom ID for a level control. */
export function buildDiscordLevelCustomId(action: DiscordLevelViewAction, context: DiscordLevelViewContext, resourceId?: string): string {
  const parts = ["dlevel", action, context.guildId, context.ownerId];
  if (action === "open") parts.push(resourceId ?? "");
  if (action === "list" && resourceId !== undefined) throw new RangeError("list controls cannot have a resource ID");
  if (parts.some((part) => !/^[A-Za-z0-9_-]{1,64}$/.test(part))) throw new RangeError("level control IDs must use short opaque tokens");
  const id = parts.join(":");
  if (id.length > 100) throw new RangeError("level control ID exceeds Discord's 100 character limit");
  return id;
}

/** Purpose: parse only the two custom ID shapes emitted by this module. */
export function parseDiscordLevelCustomId(customId: string): { action: DiscordLevelViewAction; guildId: string; ownerId: string; resourceId?: string } | null {
  if (customId.length > 100) return null;
  const parts = customId.split(":");
  if (parts[0] !== "dlevel" || parts.length < 4 || parts.length > 5) return null;
  const [, action, guildId, ownerId, resourceId] = parts;
  if ((action !== "open" && action !== "list") || !guildId || !ownerId) return null;
  if (action === "open" && (!resourceId || parts.length !== 5)) return null;
  if (action === "list" && parts.length !== 4) return null;
  if (parts.slice(2).some((part) => !/^[A-Za-z0-9_-]{1,64}$/.test(part))) return null;
  return { action, guildId, ownerId, ...(resourceId ? { resourceId } : {}) };
}

function payload(container: ContainerBuilder, files: AttachmentBuilder[] = []) {
  return {
    flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
    components: [container],
    files,
    allowedMentions: { parse: [] as never[] },
  };
}

function coinGallery(art: DiscordLevelViewArtwork): { gallery: MediaGalleryBuilder; file: AttachmentBuilder } {
  const filename = art.filename.replace(/[^A-Za-z0-9_.-]/g, "_") || "duskit-128.png";
  return {
    gallery: new MediaGalleryBuilder().addItems(
      new MediaGalleryItemBuilder().setURL(`attachment://${filename}`).setDescription("Duskits coin"),
    ),
    file: new AttachmentBuilder(art.data, { name: filename }),
  };
}

function shortNumber(value: bigint): string {
  return value.toLocaleString("en-US");
}

function validReward(reward: number): boolean {
  return Number.isSafeInteger(reward) && reward >= 1 && reward <= 10;
}

function validCounter(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validWeek(value: Date): boolean {
  return Number.isFinite(value.getTime()) && value.getUTCDay() === 1 &&
    value.getUTCHours() === 0 && value.getUTCMinutes() === 0 && value.getUTCSeconds() === 0 && value.getUTCMilliseconds() === 0;
}

function safeCopy(value: string): string {
  return escapeMarkdown(value).replace(/@/g, "@​");
}

function validProgress(view: Extract<DiscordLevelProgressViewModel, { status: "available" }>): boolean {
  if (!Number.isSafeInteger(view.level) || view.level < 0 || view.totalXp < 0n) return false;
  try {
    const currentThreshold = levelThreshold(view.level);
    const nextThreshold = levelThreshold(view.level + 1);
    return view.totalXp >= currentThreshold && view.totalXp < nextThreshold &&
      view.progressXp === view.totalXp - currentThreshold && view.nextLevelXp === nextThreshold - currentThreshold;
  } catch {
    return false;
  }
}

function weekLine(issued: number, cap: number, weekStart: Date): string {
  const valid = validWeek(weekStart);
  const start = valid ? weekStart.toISOString().slice(0, 10) : "unavailable";
  return `**${issued} of ${cap} presents issued** for the week starting ${start} at Monday 00:00 UTC. This present cap is separate from routine earning limits. Opening a present does not change this count.`;
}

/** Purpose: render caller-only guild progress and an optional policy-enabled guild leaderboard. */
export function renderDiscordLevelProgress(view: DiscordLevelProgressViewModel) {
  const container = new ContainerBuilder().setAccentColor(view.status === "available" ? COLORS.moonlit : COLORS.unavailable);
  if (
    view.status === "unavailable" ||
    view.status === "available" && !validProgress(view)
  ) {
    const reason = view.status === "unavailable" ? safeCopy(view.reason) : "Level progress could not be verified right now.";
    container.addTextDisplayComponents(text("## Your level\nProgress is unavailable right now.\n\n" + reason));
    return payload(container);
  }

  const progress = view.progressXp < 0n ? 0n : view.progressXp > view.nextLevelXp ? view.nextLevelXp : view.progressXp;
  const barSize = view.nextLevelXp > 0n ? Number((progress * 10n) / view.nextLevelXp) : 0;
  const bar = `${"▰".repeat(Math.min(10, barSize))}${"▱".repeat(10 - Math.min(10, barSize))}`;
  container
    .addTextDisplayComponents(
      text(`## Your level in this server\n**Level ${view.level}**\n${shortNumber(view.totalXp)} XP earned`),
      text(`${bar}\n${shortNumber(progress)} of ${shortNumber(view.nextLevelXp)} XP toward level ${view.level + 1}`),
      text(view.enrollment === "not-enrolled"
        ? "Your level is tracked separately from Duskits enrollment. `/level` never enrolls you; use `/duskit` if you want to enroll for future eligible presents."
        : "This progress belongs to this server. Present eligibility is shown privately in `/duskit`."),
    )
    .addSeparatorComponents(new SeparatorBuilder());

  if (view.leaderboard.status === "unavailable") {
    container.addTextDisplayComponents(text(safeCopy(view.leaderboard.reason)));
  } else if (view.leaderboard.status === "available") {
    const rows = view.leaderboard.entries.slice(0, 10).map((entry) =>
      `${entry.rank}. **${escapeMarkdown(entry.displayName).replace(/@/g, "@​")}** · Level ${entry.level} · ${shortNumber(entry.totalXp)} XP`,
    );
    container.addTextDisplayComponents(text(`### Guild leaderboard\n${rows.length ? rows.join("\n") : "No ranked members yet."}`));
  }
  return payload(container);
}

/** Purpose: render effective Earn rules only when their actual owners supply available values. */
export function renderDiscordLevelEarn(view: DiscordLevelEarnViewModel) {
  const container = new ContainerBuilder().setAccentColor(view.earningHold ? COLORS.held : COLORS.moonlit);
  const coin = coinGallery(view.coinArt);
  container.addMediaGalleryComponents(coin.gallery).addTextDisplayComponents(text("## Earn Duskits\nRules for this server"));

  if (view.leveling.status === "enabled" && validCounter(view.leveling.cooldownSeconds) && view.leveling.cooldownSeconds > 0) {
    container.addTextDisplayComponents(text(
      `**Discord levels**\nOne qualifying message earns 1 XP. Cooldown: ${view.leveling.cooldownSeconds} seconds. ${view.leveling.curveLabel}. No daily XP cap.`,
    ));
  } else {
    const explanation = view.leveling.status === "enabled" ? "Effective leveling rules could not be verified right now." : safeCopy(view.leveling.explanation);
    container.addTextDisplayComponents(text(`**Discord levels**\n${explanation}`));
  }

  if (
    view.presents.status === "enabled" &&
    validReward(view.presents.rewardMin) && validReward(view.presents.rewardMax) && view.presents.rewardMin <= view.presents.rewardMax &&
    validCounter(view.presents.issuedThisWeek) && validCounter(view.presents.weeklyCap) && view.presents.issuedThisWeek <= view.presents.weeklyCap &&
    validWeek(view.presents.weekStart)
  ) {
    container.addTextDisplayComponents(text(
      `**Level Up Presents**\n${view.presents.enrolled
        ? "You are enrolled for future eligible level crossings. No Clash account link is required."
        : "You are not enrolled. Enroll through `/duskit` to become eligible for future crossings; earlier levels are not backfilled."}\nReward range: ${view.presents.rewardMin}–${view.presents.rewardMax} Duskits. ${weekLine(view.presents.issuedThisWeek, view.presents.weeklyCap, view.presents.weekStart)} Capped crossings do not roll over or backfill.`,
    ));
  } else {
    const explanation = view.presents.status === "enabled" ? "Present eligibility could not be verified right now." : safeCopy(view.presents.explanation);
    container.addTextDisplayComponents(text(`**Level Up Presents**\n${explanation}`));
  }

  if (view.earningHold) {
    container.addSeparatorComponents(new SeparatorBuilder()).addTextDisplayComponents(
      text("**Opening is paused while Dusk earnings are held.** Unopened presents stay in your inventory and can be opened after the hold is lifted."),
    );
  }
  return payload(container, [coin.file]);
}

/** Purpose: render caller-only gift inventory with no reward preview before settlement. */
export function renderDiscordLevelPresentInventory(view: DiscordLevelPresentInventoryViewModel) {
  const container = new ContainerBuilder().setAccentColor(view.earningHold ? COLORS.held : COLORS.moonlit);
  const coin = coinGallery(view.coinArt);
  const files = [coin.file];
  if (!validCounter(view.issuedThisWeek) || !validCounter(view.weeklyCap) || view.issuedThisWeek > view.weeklyCap || !validWeek(view.weekStart)) {
    container.addMediaGalleryComponents(coin.gallery).addTextDisplayComponents(text("## Your Level Up Presents\nInventory details could not be verified right now."));
    return payload(container, files);
  }
  container.addMediaGalleryComponents(coin.gallery).addTextDisplayComponents(
    text("## Your Level Up Presents\nGuild-local inventory · presents do not expire"),
    text(weekLine(view.issuedThisWeek, view.weeklyCap, view.weekStart)),
  );
  if (view.earningHold) {
    container.addTextDisplayComponents(text("**Opening is paused while Dusk earnings are held.** Unopened presents stay in your inventory."));
  }

  const presentArt = view.presentArtwork;
  if (presentArt) {
    const attachmentName = presentArt.filename.replace(/[^A-Za-z0-9_.-]/g, "_");
    files.push(new AttachmentBuilder(presentArt.data, { name: attachmentName }));
  }

  for (const present of view.presents) {
    container.addSeparatorComponents(new SeparatorBuilder());
    if (present.state === "pending") {
      container.addTextDisplayComponents(text(`**Level ${present.level} present**\nIts status is still being confirmed. No reward or opening action is available yet.`));
    } else if (present.state === "opened") {
      container.addTextDisplayComponents(text(validReward(present.reward)
        ? `**Level ${present.level} present · opened**\n${present.reward} Duskits credited.`
        : `**Level ${present.level} present · opened**\nReward details are unavailable right now.`));
    } else {
      if (presentArt) {
        container.addMediaGalleryComponents(
          new MediaGalleryBuilder().addItems(
            new MediaGalleryItemBuilder().setURL(`attachment://${presentArt.filename.replace(/[^A-Za-z0-9_.-]/g, "_")}`).setDescription("Moonlit Level Up Present"),
          ),
        );
      }
      container.addTextDisplayComponents(text(`### Level ${present.level}\nLevel ${present.level} reached. Your Level Up Present is ready.\nReward hidden until you open it.`));
      container.addActionRowComponents(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(buildDiscordLevelCustomId("open", view.context, present.id))
            .setLabel("Open present")
            .setStyle(ButtonStyle.Primary)
            .setDisabled(view.earningHold),
        ),
      );
    }
  }
  if (view.presents.length === 0) container.addTextDisplayComponents(text("No Level Up Presents are in your inventory."));
  return payload(container, files);
}

/** Purpose: reveal a reward only after the ledger owner confirms the exact settlement. */
export function renderDiscordLevelPresentOpened(view: DiscordLevelOpenedViewModel) {
  const container = new ContainerBuilder().setAccentColor(COLORS.moonlit);
  const coin = coinGallery(view.coinArt);
  const backControl = parseDiscordLevelCustomId(view.backControlId);
  if (
    !Number.isSafeInteger(view.level) || view.level < 1 || !validReward(view.reward) ||
    !Number.isSafeInteger(view.balanceBefore) || view.balanceBefore < 0 ||
    !Number.isSafeInteger(view.balanceAfter) || !Number.isSafeInteger(view.balanceBefore + view.reward) || view.balanceAfter !== view.balanceBefore + view.reward ||
    backControl?.action !== "list" || backControl.guildId !== view.context.guildId || backControl.ownerId !== view.context.ownerId
  ) {
    container.addMediaGalleryComponents(coin.gallery).addTextDisplayComponents(
      text("## Present status\nThe opening result could not be confirmed. Check your presents again before retrying."),
    );
    return payload(container, [coin.file]);
  }
  container
    .addMediaGalleryComponents(coin.gallery)
    .addTextDisplayComponents(
      text(`## You opened your Level ${view.level} gift\n**+${view.reward} Duskits**\nWallet balance: **${view.balanceAfter.toLocaleString("en-US")} Duskits** (was ${view.balanceBefore.toLocaleString("en-US")})`),
    )
    .addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(view.backControlId).setLabel("Back to presents").setStyle(ButtonStyle.Secondary),
      ),
    );
  return payload(container, [coin.file]);
}
