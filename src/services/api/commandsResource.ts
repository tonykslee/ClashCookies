import { ApplicationCommandOptionType, ChatInputCommandInteraction } from "discord.js";
import type { Command } from "../../Command";
import {
  buildUsageLines,
  getAdminDefaultTargetsForCommand,
  getFwaLeaderDefaultTargetsForCommand,
  getHelpCommandDoc,
} from "../CommandDocumentation";
import {
  CommandPermissionService,
  getCommandTargetsFromInteraction,
  TICKET_STAFF_TARGETS,
} from "../CommandPermissionService";
import type { SettingsService } from "../SettingsService";

export type ApiDefaultAudience =
  | "everyone"
  | "fwa_leader"
  | "administrator"
  | "ticket_staff"
  | "unknown";

export type ApiCommandOption = {
  name: string;
  description: string;
  type: string;
  required: boolean;
  autocomplete: boolean;
  choices?: string[];
};

export type ApiCommand = {
  name: string;
  command: string;
  subcommandGroup: string | null;
  subcommand: string | null;
  description: string;
  usage: string;
  examples: string[];
  options: ApiCommandOption[];
  defaultAudience: ApiDefaultAudience;
  permission: string;
};

export type ApiCommandCategory = {
  name: string;
  description: string;
  commands: ApiCommand[];
};

export type CommandsResponse = {
  apiVersion: "v1";
  categories: ApiCommandCategory[];
  meta: {
    categoryCount: number;
    commandCount: number;
    audienceBasis: "documented_defaults";
  };
};

type RegistryOption = {
  name: string;
  description?: string;
  type: ApplicationCommandOptionType;
  required?: boolean;
  autocomplete?: boolean;
  choices?: { name: string }[];
  options?: RegistryOption[];
};

type Leaf = {
  group: RegistryOption | null;
  subcommand: RegistryOption | null;
};

const UNGROUPED_CATEGORY = "General";

const OPTION_TYPE_LABELS: Partial<Record<ApplicationCommandOptionType, string>> = {
  [ApplicationCommandOptionType.String]: "text",
  [ApplicationCommandOptionType.Integer]: "number",
  [ApplicationCommandOptionType.Boolean]: "true/false",
  [ApplicationCommandOptionType.User]: "user",
  [ApplicationCommandOptionType.Channel]: "channel",
  [ApplicationCommandOptionType.Role]: "role",
  [ApplicationCommandOptionType.Mentionable]: "user or role",
  [ApplicationCommandOptionType.Number]: "number",
  [ApplicationCommandOptionType.Attachment]: "file",
};

/** Short badge text the website renders next to a command; empty means no badge. */
const AUDIENCE_BADGES: Record<ApiDefaultAudience, string> = {
  everyone: "",
  fwa_leader: "Leader",
  administrator: "Admin",
  ticket_staff: "Ticket staff",
  unknown: "Unverified",
};

/** Owner controls are not part of a public command directory. */
const PRIVATE_COMMANDS = new Set(["release-notes"]);

/** Defaults only: this reader never returns stored per-server role overrides. */
const defaultPolicyReader = new CommandPermissionService({
  get: async () => null,
} as unknown as SettingsService);

/** Purpose: flatten one registered command into the paths a member can actually type. */
function listLeaves(command: Command): Leaf[] {
  const leaves: Leaf[] = [];
  for (const option of (command.options ?? []) as RegistryOption[]) {
    if (option.type === ApplicationCommandOptionType.Subcommand) {
      leaves.push({ group: null, subcommand: option });
    } else if (option.type === ApplicationCommandOptionType.SubcommandGroup) {
      for (const subcommand of option.options ?? []) {
        leaves.push({ group: option, subcommand });
      }
    }
  }
  return leaves.length > 0 ? leaves : [{ group: null, subcommand: null }];
}

/** Purpose: classify one command path's built-in default audience without evaluating any user. */
async function resolveDefaultAudience(
  command: Command,
  leaf: Leaf,
  path: string,
): Promise<ApiDefaultAudience> {
  const enforced = command.enforcedAudience;
  if (enforced && (!enforced.subcommandGroup || enforced.subcommandGroup === leaf.group?.name)) {
    return enforced.audience;
  }

  // Resolve targets exactly as the interaction listener does for an invocation without options.
  const targets = getCommandTargetsFromInteraction({
    commandName: command.name,
    options: {
      getSubcommandGroup: () => leaf.group?.name ?? null,
      getSubcommand: () => leaf.subcommand?.name ?? null,
      getUser: () => null,
      getRole: () => null,
    },
  } as unknown as ChatInputCommandInteraction);
  if (targets.some((target) => TICKET_STAFF_TARGETS.includes(target))) return "ticket_staff";
  // No permission target means there is no documented default to report.
  if (targets.length === 0) return "unknown";

  const { defaultKind } = await defaultPolicyReader.getPermissionPolicy(targets);
  if (defaultKind === "legacy_restrictive") return "unknown";
  if (defaultKind === "owner") return "unknown"; // Not represented in the public audience schema; this command is filtered below.
  if (defaultKind !== "everyone") return defaultKind;

  // /help and the permission policy keep separate lists. Never publish "everyone" when they disagree.
  const slashPath = `/${path}`;
  const documentedAsRestricted = [
    ...getAdminDefaultTargetsForCommand(command.name),
    ...getFwaLeaderDefaultTargetsForCommand(command.name),
  ].some((target) => slashPath === target || slashPath.startsWith(`${target} `));
  return documentedAsRestricted ? "unknown" : "everyone";
}

/** Purpose: allowlist the parameter fields that are safe and useful to publish. */
function toApiOption(option: RegistryOption): ApiCommandOption {
  return {
    name: option.name,
    description: option.description ?? "",
    type: OPTION_TYPE_LABELS[option.type] ?? "text",
    required: option.required === true,
    autocomplete: option.autocomplete === true,
    ...(option.choices?.length ? { choices: option.choices.map((choice) => choice.name) } : {}),
  };
}

/** Purpose: build one directory entry from registry data plus matching /help examples. */
async function toApiCommand(command: Command, leaf: Leaf): Promise<ApiCommand> {
  const name = [command.name, leaf.group?.name, leaf.subcommand?.name].filter(Boolean).join(" ");
  const options: RegistryOption[] = leaf.subcommand
    ? leaf.subcommand.options ?? []
    : command.options ?? [];
  const defaultAudience = await resolveDefaultAudience(command, leaf, name);
  const examples = (getHelpCommandDoc(command.name)?.examples ?? []).filter(
    (example) => example === `/${name}` || example.startsWith(`/${name} `),
  );
  return {
    name,
    command: command.name,
    subcommandGroup: leaf.group?.name ?? null,
    subcommand: leaf.subcommand?.name ?? null,
    description: leaf.subcommand?.description ?? command.description,
    usage: buildUsageLines({ name, options })[0] ?? `/${name}`,
    examples,
    options: options.map(toApiOption),
    defaultAudience,
    permission: AUDIENCE_BADGES[defaultAudience],
  };
}

/** Purpose: title-case a root command name the same way the website labels categories. */
function toCategoryName(commandName: string): string {
  return commandName.replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

/**
 * Purpose: derive the public command directory from the registry and /help metadata.
 * A command with subcommands forms its own category; single commands share "General".
 */
export async function buildCommandsResponse(
  commands: readonly Command[],
): Promise<CommandsResponse> {
  const categories = new Map<string, ApiCommandCategory>();
  for (const command of [...commands].filter((entry) => !PRIVATE_COMMANDS.has(entry.name)).sort((a, b) => a.name.localeCompare(b.name))) {
    const leaves = listLeaves(command);
    const grouped = leaves[0]?.subcommand != null;
    const categoryName = grouped ? toCategoryName(command.name) : UNGROUPED_CATEGORY;
    const category = categories.get(categoryName) ?? {
      name: categoryName,
      description: grouped ? getHelpCommandDoc(command.name)?.summary ?? command.description : "",
      commands: [],
    };
    for (const leaf of leaves) {
      category.commands.push(await toApiCommand(command, leaf));
    }
    categories.set(categoryName, category);
  }

  const sorted = [...categories.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const category of sorted) {
    category.commands.sort((a, b) => a.name.localeCompare(b.name));
  }
  return {
    apiVersion: "v1",
    categories: sorted,
    meta: {
      categoryCount: sorted.length,
      commandCount: sorted.reduce((total, category) => total + category.commands.length, 0),
      audienceBasis: "documented_defaults",
    },
  };
}
