// Entirely made-up ChocolateClash war page shared by the import tests.
type Hit = [target: number, stars: number, percent: number];
export const OURS: Hit[][] = [
  [
    [1, 3, 100],
    [2, 2, 70],
  ],
  [[2, 3, 100]],
  [[3, 2, 60]],
  [],
  [[1, 1, 30]],
];
const THEIRS: Hit[][] = [[[1, 2, 80]], [], [], [], []];

const cell = (hits: Hit[], suffix: string) =>
  hits.length === 0
    ? "No attacks"
    : hits
        .map(([t, s, p], i) => `${i + 1}. Hit #${t}: ${s} stars ${p}${suffix}<br>`)
        .join("");

const member = (side: string, position: number, name: string, css = "") =>
  `<td${css}>${position}</td><td>${name} (<a href="https://cc.test/member.php?tag=${side}${position}">#${side}${position}</a>)</td>`;

export function page(
  options: { ours?: Hit[][]; header?: string; status?: string; updated?: string } = {},
): string {
  const ours = options.ours ?? OURS;
  const rows = ours
    .map(
      (hits, index) =>
        `<tr>${member("PA", index + 1, index === 0 ? "A &amp; (B)" : `Ours${index + 1}`)}<td>${cell(hits, "%")}</td>` +
        `${member("PB", index + 1, `Theirs${index + 1}`, ' class="lb"')}<td>${cell(THEIRS[index], "")}</td></tr>`,
    )
    .join("");
  return `<a href="warinspect.php?n=42&amp;showflags">flags</a>
    <b>Prep. Day Start: </b>2026-01-01 11:00:00<br>
    <b>Battle Day Start: </b>2026-01-02 10:00:00<br>
    <b>War Ends: </b>2026-01-03 10:00:00<br><br>
    <b>Status: </b>${options.status ?? "War Ended"}<br>
    <b>Last Updated: </b>${options.updated ?? "2026-01-03 12:00:00"}<br>
    <table><tbody><tr><td>&nbsp;</td><td colspan="2" style="width:48%"><b>Clan A</b></td></tr>
    <tr><td style="width:2%">&nbsp;</td>
    <td colspan="2">
      Alpha (<a href="https://cc.test/clan.php?tag=AAA">#AAA</a>) lvl. 5<br>
      5 people,
      ${options.header ?? "8★\n52%\n5 Attacks"}
    </td>
    <td class="lb">&nbsp;</td>
    <td colspan="2">
      Bravo (<a href="https://cc.test/clan.php?tag=BBB">#BBB</a>) lvl. 5<br>
      5 people,
      2★
      16%
      1 Attacks
    </td></tr>
    <tr></tr>${rows}  </tbody></table>`;
}

export function rawWar(overrides: Record<string, unknown> = {}) {
  return {
    chocolateClashWarId: 42,
    pageFile: "42.html",
    clanTag: "#AAA",
    opponentTag: "#BBB",
    syncNumber: 10,
    matchType: "FWA",
    expectedOutcome: "WIN",
    warLog: {
      endTime: "20260103T100001.000Z",
      teamSize: 5,
      result: "win",
      clan: { stars: 8, destructionPercentage: 52, attacks: 5 },
      opponent: { tag: "#BBB", stars: 2, destructionPercentage: 16 },
    },
    ...overrides,
  };
}
