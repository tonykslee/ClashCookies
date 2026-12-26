/* Operator-editable public links. Keep the channel URL empty until verified and approved.
   The invite adds the production bot to a server without asking for Administrator.
   Turn accountRouteEnabled on only after sign-in is live. */
window.DUSK_PUBLIC_CONFIG = {
  discordInviteUrl: "https://discord.com/oauth2/authorize?client_id=1131335782016237749&permissions=2252195353848912&integration_type=0&scope=bot+applications.commands",
  announcementChannelUrl: "",
  commandsRouteEnabled: false,
  accountRouteEnabled: false,
  changelogApiUrl: "https://api.duskhq.xyz/api/v1/changelog"
};
