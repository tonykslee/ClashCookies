function abbreviate(raw: string): string {
  const words = raw.normalize("NFKD").replace(/[̀-ͯ]/g, "").toUpperCase().match(/[A-Z0-9]+/g) ?? [];
  if (words.length === 0) return "CLAN";
  if (words.length === 1) return words[0]!.slice(0, 4);
  return words.map((word) => word[0]).join("").slice(0, 4);
}

function compactWeight(text: string): string {
  if (!/^\d[\d,]*$/.test(text)) return text;
  const value = Number(text.replace(/,/g, ""));
  const scale = value >= 1_000_000 ? 1_000_000 : value >= 1_000 ? 1_000 : 1;
  return scale === 1 ? text : `${Number((value / scale).toFixed(2))}${scale === 1_000_000 ? "m" : "k"}`;
}

/** One header, one column per clan in the existing clan order. */
export function buildCompoStateMobileTable(
  rows: readonly (readonly string[])[],
  unproven: readonly boolean[] = [],
  configuredClanLabels: readonly (string | null)[] = [],
): string[][] {
  const [head = [], ...clans] = rows;
  const used = new Set<string>();
  const headers = clans.map(([raw = "?"], index) => {
    const configured = configuredClanLabels[index]?.trim();
    const base = configured || abbreviate(raw);
    let label = base;
    for (let suffix = 2; used.has(label); suffix++) {
      const tail = String(suffix);
      label = base.slice(0, Math.max(1, 4 - tail.length)) + tail;
    }
    used.add(label);
    return /~\s*$/.test(raw) ? label + "~" : label;
  });
  if (!clans.length) return [["Metric", "No data"]];
  const metrics = head.flatMap((name, index) =>
      index === 0 || name === "Resolved Total" ? [] : [[
        name === "Planning Total" ? "Plan Wt" : name === "DF" ? "Deferred" : name,
        ...clans.map((row, clanIndex) => {
          if (unproven[clanIndex]) return "?";
          const cell = row[index] ?? "?";
          return name === "Planning Total" ? compactWeight(cell) : cell;
        }),
      ]],
    );
  const playersIndex = metrics.findIndex((row) => row[0] === "Players");
  const missingIndex = metrics.findIndex((row) => row[0] === "Missing");
  if (playersIndex >= 0 && missingIndex >= 0 && playersIndex > missingIndex) {
    metrics.splice(missingIndex, 0, ...metrics.splice(playersIndex, 1));
  }
  const deferredIndex = metrics.findIndex((row) => row[0] === "Deferred");
  const th19Index = metrics.findIndex((row) => row[0] === "TH19");
  if (deferredIndex >= 0 && th19Index > deferredIndex) {
    metrics.splice(th19Index, 0, ["", ...headers.map(() => "")]);
  }
  return [["Metric", ...headers], ...metrics];
}
