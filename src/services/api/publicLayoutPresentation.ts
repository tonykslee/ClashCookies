/**
 * Public presentation policy for member-authored layout values. Stored text and URLs are untrusted:
 * anything that cannot be shown safely is removed or returned as null.
 */
import { parseClashLayoutLink } from "../ClashLayoutLinkService";

export const PUBLIC_TITLE_MAX_LENGTH = 100;
export const PUBLIC_DESCRIPTION_MAX_LENGTH = 1000;
const PUBLIC_IMAGE_URL_MAX_LENGTH = 512;

const LAYOUT_ID_PATTERN = /^TH[0-9]{1,3}:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9_-]{1,256}$/;
const DISCORD_HOST_PATTERN = /(^|\.)(discord(app)?\.(com|net|gg|media)|dsc\.gg)$/i;
const PRIVATE_HOST_SUFFIX_PATTERN = /\.(local|localhost|internal|lan|home|corp)$/i;

/** Ordered removals: URLs and addresses go before the handle and ID rules that would split them. */
const TEXT_RULES: [RegExp, string][] = [
  // Custom emoji keep their name; markdown links keep their label.
  [/<a?:(\w+):\d+>/g, ":$1:"],
  [/\[([^\]\n]*)\]\([^)\n]*\)/g, "$1"],
  // Mentions, command references, timestamps and any other angle-bracket markup.
  [/<[^<>\n]*>/g, ""],
  // URLs with a scheme, "www." addresses, email addresses and bare Discord or path-bearing domains.
  [/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:)\S*/gi, ""],
  [/[^\s@]+@[^\s@]+\.[a-z]{2,}/gi, ""],
  [/\b(?:[\w-]+\.)*(?:discord(?:app)?\.(?:com|net|gg|media)|dsc\.gg)\b\S*/gi, ""],
  [/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\/\S*/gi, ""],
  // Clash player tags identify a member's village; layout notes never need them.
  [/(?<![\w&])#[0289PYLQGRJCUV]{4,12}(?![\w])/gi, ""],
  // @handles (including @everyone and @here), raw snowflake-length IDs and stray brackets.
  [/@[\w.]+/g, ""],
  [/\d{15,}/g, ""],
  [/[<>]/g, ""],
];

/** Purpose: reduce member-authored text to bounded plain text without identifiers, links or markup. */
export function toPublicText(value: string | null | undefined, maxLength: number): string | null {
  // Normalize look-alike characters and drop invisible ones first, so they cannot hide a match.
  let text = String(value ?? "")
    .normalize("NFKC")
    .replace(/\r\n?/g, "\n")
    .replace(/(?![\n\t\u200D])[\p{Cc}\p{Cf}]/gu, "")
    .replace(/(?<=\p{ASCII})\u200D|\u200D(?=\p{ASCII})/gu, "");
  for (const [pattern, replacement] of TEXT_RULES) {
    text = text.replace(pattern, replacement);
  }
  text = text
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // Truncate by code point so a surrogate pair is never split.
  return [...text].slice(0, maxLength).join("").trim() || null;
}

/**
 * Purpose: rebuild a stored layout link from its validated parts, so extra query parameters,
 * credentials and fragments are never published.
 */
export function toPublicLayoutLink(value: string): string | null {
  try {
    const { layoutLink, layoutId } = parseClashLayoutLink(value);
    const url = new URL(layoutLink);
    if (url.username || url.password || !LAYOUT_ID_PATTERN.test(layoutId)) return null;
    const language = /^\/([a-z]{2})\/?$/.exec(url.pathname)?.[1] ?? "en";
    return `https://link.clashofclans.com/${language}?action=OpenLayout&id=${encodeURIComponent(layoutId)}`;
  } catch {
    return null;
  }
}

/**
 * Purpose: publish only plain https images on public hosts.
 * Query strings can carry access tokens, and Discord URLs embed channel and message IDs.
 */
export function toPublicImageUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    const host = url.hostname.replace(/\.$/, "");
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.search) {
      return null;
    }
    if (
      !host.includes(".") ||
      host.startsWith("[") ||
      /^[0-9.]+$/.test(host) ||
      PRIVATE_HOST_SUFFIX_PATTERN.test(host) ||
      DISCORD_HOST_PATTERN.test(host)
    ) {
      return null;
    }
    const path = decodeURIComponent(url.pathname);
    if (/discord|@|\d{15,}/i.test(path)) return null;
    url.hash = "";
    url.search = "";
    const normalized = url.toString();
    return normalized.length <= PUBLIC_IMAGE_URL_MAX_LENGTH ? normalized : null;
  } catch {
    return null;
  }
}
