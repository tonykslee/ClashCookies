// Preloaded into a spawned owner console (`node -r`) so a sign-in needs no Discord. Test use only.
const id = process.env.OWNER_CONSOLE_STUB_ACCOUNT;

globalThis.fetch = async (url) => {
  if (!String(url).startsWith("https://discord.com/api/")) throw new Error("Unexpected request");
  const body = String(url).endsWith("/oauth2/token") ? { access_token: "stub" } : { id, username: "owner" };
  return { ok: true, json: async () => body };
};
