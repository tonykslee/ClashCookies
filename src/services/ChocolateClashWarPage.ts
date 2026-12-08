// Strict parser for a saved ChocolateClash war page (#2279). It reads only what the page
// shows: there are no attack times and no war-wide attack order. Anything unexpected throws,
// so a changed or partial page is never imported as if it were complete.

export type WarPageAttack = {
  /** 1 or 2: the player's own first or second attack, not a war-wide order. */
  attackNumber: number;
  defenderPosition: number;
  stars: number;
  destruction: number;
};

export type WarPageMember = {
  tag: string;
  name: string;
  position: number;
  attacks: WarPageAttack[];
};

export type WarPageSide = {
  tag: string;
  name: string;
  /** Totals printed in the page header. */
  stars: number;
  destruction: number;
  attacks: number;
  members: WarPageMember[];
};

export type WarPage = {
  warPageId: number;
  status: string;
  prepStartTime: Date;
  battleStartTime: Date;
  endTime: Date;
  lastUpdatedTime: Date;
  sides: [WarPageSide, WarPageSide];
};

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeText(value: string): string {
  return value
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
      if (entity[0] !== "#") return ENTITIES[entity.toLowerCase()] ?? match;
      const hex = entity[1].toLowerCase() === "x";
      return String.fromCodePoint(parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10));
    })
    .trim();
}

function required(match: RegExpMatchArray | null, what: string): RegExpMatchArray {
  if (!match) throw new Error(`war_page_unreadable:${what}`);
  return match;
}

/** Purpose: page times are UTC, shown without a zone. */
function pageTime(html: string, label: string): Date {
  const [, day, time] = required(
    html.match(new RegExp(`<b>${label}: </b>(\\d{4}-\\d{2}-\\d{2}) (\\d{2}:\\d{2}:\\d{2})<br>`)),
    label,
  );
  return new Date(`${day}T${time}.000Z`);
}

function parseHeaderSide(cell: string): Omit<WarPageSide, "members"> {
  const [, name, tag] = required(
    cell.match(/^\s*([\s\S]*?) \(<a href="[^"]*clan\.php\?tag=([0-9A-Z]+)">/),
    "clan",
  );
  const [, , stars, destruction, attacks] = required(
    cell.match(/(\d+) people,\s*(\d+)★\s*([\d.]+)%\s*(\d+) Attacks/),
    "totals",
  );
  return {
    tag: `#${tag}`,
    name: decodeText(name),
    stars: Number(stars),
    destruction: Number(destruction),
    attacks: Number(attacks),
  };
}

function parseAttacks(cell: string): WarPageAttack[] {
  if (cell === "No attacks") return [];
  const pattern = /(\d)\. Hit #(\d+): ([0-3]) stars (\d+)%?<br>/g;
  const attacks = [...cell.matchAll(pattern)].map((match) => ({
    attackNumber: Number(match[1]),
    defenderPosition: Number(match[2]),
    stars: Number(match[3]),
    destruction: Number(match[4]),
  }));
  const complete =
    cell.replace(pattern, "") === "" &&
    attacks.length >= 1 &&
    attacks.length <= 2 &&
    attacks.every((attack, index) => attack.attackNumber === index + 1) &&
    attacks.every((attack) => attack.destruction <= 100);
  if (!complete) throw new Error("war_page_unreadable:attacks");
  return attacks;
}

// The site does not escape names, so a name that looks like markup is saved as an element
// that may close after the tag link.
const MEMBER = String.raw`<td(?: class="lb")?>(\d+)</td><td>((?:(?!</td>|<a href)[\s\S])*) \(<a href="[^"]*member\.php\?tag=([0-9A-Z]+)">#[0-9A-Z]+</a>\)(?:</[a-z][\w-]*>)*</td><td>((?:(?!</td>)[\s\S])*)</td>`;

export function parseChocolateClashWarPage(html: string): WarPage {
  const [, warPageId] = required(html.match(/warinspect\.php\?n=(\d+)/), "war_id");
  const [, status] = required(html.match(/<b>Status: <\/b>([^<]+)<br>/), "status");

  const header = [...html.matchAll(/<td colspan="2">([\s\S]*?)<\/td>/g)];
  if (header.length !== 2) throw new Error("war_page_unreadable:header");
  const headerSides = header.map((cell) => parseHeaderSide(cell[1]));

  const tableStart = html.indexOf("<tr></tr>");
  const tableEnd = html.indexOf("</tbody>", tableStart);
  if (tableStart < 0 || tableEnd < 0) throw new Error("war_page_unreadable:table");
  const rows = html
    .slice(tableStart + "<tr></tr>".length, tableEnd)
    .split("</tr>")
    .map((row) => row.trim())
    .filter((row) => row !== "");

  const members: [WarPageMember[], WarPageMember[]] = [[], []];
  const rowPattern = new RegExp(`^<tr>${MEMBER}${MEMBER}$`);
  rows.forEach((row, index) => {
    const match = required(row.match(rowPattern), "member_row");
    for (const side of [0, 1] as const) {
      const [position, name, tag, cell] = match.slice(1 + side * 4, 5 + side * 4);
      if (Number(position) !== index + 1) throw new Error("war_page_unreadable:positions");
      members[side].push({
        tag: `#${tag}`,
        // A name read as markup has lost its original text: leave it unknown.
        name: name.includes("<") ? "" : decodeText(name),
        position: Number(position),
        attacks: parseAttacks(cell),
      });
    }
  });

  const tags = members.flat().map((member) => member.tag);
  if (rows.length === 0 || new Set(tags).size !== tags.length) {
    throw new Error("war_page_unreadable:roster");
  }
  const targets = members.flat().flatMap((member) => member.attacks);
  if (targets.some((hit) => hit.defenderPosition < 1 || hit.defenderPosition > rows.length)) {
    throw new Error("war_page_unreadable:target");
  }

  return {
    warPageId: Number(warPageId),
    status: status.trim(),
    prepStartTime: pageTime(html, "Prep\\. Day Start"),
    battleStartTime: pageTime(html, "Battle Day Start"),
    endTime: pageTime(html, "War Ends"),
    lastUpdatedTime: pageTime(html, "Last Updated"),
    sides: [
      { ...headerSides[0], members: members[0] },
      { ...headerSides[1], members: members[1] },
    ],
  };
}
