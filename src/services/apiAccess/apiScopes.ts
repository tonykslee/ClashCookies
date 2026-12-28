/** The scope catalog. A scope's class decides who must agree before data flows; nothing is granted by default. */
export const API_SCOPES = {
  "commands:read": { label: "Command directory", scopeClass: "reference" },
  "fwa-layouts:read": { label: "FWA layouts", scopeClass: "reference" },
  "clans:read": { label: "Clan directory", scopeClass: "reference" },
  "fwa-blacklist:read": { label: "Blacklist snapshot (sensitive)", scopeClass: "restricted" },
  "fwa-archive:read:guild": { label: "War archive of one server", scopeClass: "server-private" },
} as const;

export type ApiScope = keyof typeof API_SCOPES;

export const FWA_ARCHIVE_SCOPE: ApiScope = "fwa-archive:read:guild";

export function isApiScope(value: string): value is ApiScope {
  return Object.prototype.hasOwnProperty.call(API_SCOPES, value);
}

/** Server-private data also needs the consent of each server it comes from. */
export function needsGuildConsent(scope: string): boolean {
  return isApiScope(scope) && API_SCOPES[scope].scopeClass === "server-private";
}

/** Stored lists are space-separated. */
export function splitList(value: string): string[] {
  return value.split(" ").filter(Boolean);
}

/** Developer-written text as inert plain text: no mentions, markdown or masked links. */
export function plainText(value: string, max: number): string {
  return value.replaceAll("@", "@\u200b").replaceAll(/[`*_~|<>[\]()\\]/g, "").replaceAll("://", ":\u200b//")
    .replaceAll(/\s+/g, " ").trim().slice(0, max);
}
