import { Client } from "discord.js";
import { getTrackedClanRepRoleSyncRuntime } from "../services/TrackedClanRepRoleSyncService";

let isRegistered = false;

/** Purpose: reconcile clan rep roles when an eligible rep joins a server (DB-only, single-user scope). */
export default (client: Client): void => {
  if (isRegistered) return;
  isRegistered = true;
  client.on("guildMemberAdd", (member) => {
    getTrackedClanRepRoleSyncRuntime(client).onMemberJoin(member);
  });
};
