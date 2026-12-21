/** At most two clan columns per mobile panel, in the same order as the state rows. */
export function buildCompoStateMobilePanels(rows: readonly (readonly string[])[], coverage: readonly string[] = []): string[][][] {
  const [head = [], ...clans] = rows;
  const columns = head.flatMap((name, index) =>
    index === 0 || name === "Resolved Total" ? [] : [{ index, name: name === "Planning Total" ? "Plan Wt" : name === "DF" ? "Deferred" : name }],
  );
  const panels: string[][][] = [];
  const showCoverage = coverage.length === clans.length && coverage.some((label) => label !== "Current");
  for (let start = 0; start < clans.length; start += 2) {
    const visible = clans.slice(start, start + 2);
    panels.push([
      ["Metric", ...visible.map((clan) => clan[0] ?? "?")],
      ...(showCoverage ? [["Coverage", ...coverage.slice(start, start + visible.length)]] : []),
      ...columns.map(({ index, name }) => [name, ...visible.map((clan) => clan[index] ?? "?")]),
    ]);
  }
  return panels.length ? panels : [[["Metric", "No data"]]];
}

/** Keep even long unbroken names visible without widening a phone panel. */
export function wrapCompoStateMobileCell(text: string, maxChars = 9): string[] {
  const lines: string[] = [];
  let remaining = text.replace(/\s+/g, " ").trim();
  while (remaining.length > maxChars) {
    const space = remaining.lastIndexOf(" ", maxChars);
    const end = space > 0 ? space : maxChars;
    lines.push(remaining.slice(0, end));
    remaining = remaining.slice(end).trimStart();
  }
  lines.push(remaining);
  return lines;
}

/** Lossless full mobile-table alternative when too many panels fit in Discord attachments. */
export function formatCompoStateMobileTableNotes(panels: readonly (readonly (readonly string[])[])[]): string {
  return panels.map((panel) => panel.map((row) => row.join(" | ")).join("\n")).join("\n\n");
}
