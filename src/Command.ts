import {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  Client,
} from "discord.js";
import { CoCService } from "./services/CoCService";

export interface Command {
  name: string;
  description: string;
  options?: any[];
  /** Purpose: opt a command out of framework-added visibility controls when its response policy is fixed. */
  suppressVisibilityOption?: boolean;
  /** Purpose: keep Discord's built-in command visibility restricted for sensitive developer commands. */
  default_member_permissions?: string;
  /**
   * Purpose: document that `run` itself requires this audience, whatever the listener allows, for the
   * whole command or one subcommand group. Descriptive only (published by the REST API); it does not
   * authorize or deny anything.
   */
  enforcedAudience?: { audience: "administrator"; subcommandGroup?: string };
  run: (
    client: Client,
    interaction: ChatInputCommandInteraction,
    cocService: CoCService
  ) => Promise<void>;
  autocomplete?: (
    interaction: AutocompleteInteraction
  ) => Promise<void>;
}
