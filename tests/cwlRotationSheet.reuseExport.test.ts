import axios from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  cwlRotationExport: {
    findFirst: vi.fn(),
    upsert: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  hasInitializedPrismaClient: () => false,
  prisma: prismaMock,
}));

import { GoogleSheetsService } from "../src/services/GoogleSheetsService";
import { cwlRotationService } from "../src/services/CwlRotationService";
import { cwlRotationSheetService } from "../src/services/CwlRotationSheetService";

const SHEET_ID = 101;

/**
 * In-memory Sheets API for one spreadsheet. As in the real API, deleting a table
 * also deletes the contents of its range:
 * https://developers.google.com/workspace/sheets/api/guides/tables
 */
function fakeGoogleSheets() {
  let tabName = "";
  let cells: string[][] = [];
  let tables: any[] = [];

  vi.spyOn(GoogleSheetsService.prototype as any, "getAccessToken").mockResolvedValue("token");
  vi.spyOn(axios, "get").mockImplementation(async () => ({
    data: {
      spreadsheetId: "sheet-1",
      sheets: [{ properties: { sheetId: SHEET_ID, title: tabName, index: 0 }, tables }],
    },
  }));
  vi.spyOn(axios, "post").mockImplementation(async (url: string, body: any) => {
    if (url.endsWith("/v4/spreadsheets")) {
      tabName = body.sheets[0].properties.title;
      return { data: { spreadsheetId: "sheet-1", spreadsheetUrl: "https://sheets.test/sheet-1" } };
    }
    if (url.endsWith("/values:batchUpdate")) {
      for (const { values } of body.data) {
        values.forEach((row: string[], rowIndex: number) => {
          cells[rowIndex] = [...row];
        });
      }
    }
    for (const request of body.requests ?? []) {
      if (request.addTable) tables.push(request.addTable.table);
      if (request.deleteTable) {
        const { range } = tables.find((table) => table.tableId === request.deleteTable.tableId);
        cells = cells.map((row, rowIndex) =>
          rowIndex >= range.startRowIndex && rowIndex < range.endRowIndex ? [] : row,
        );
        tables = tables.filter((table) => table.tableId !== request.deleteTable.tableId);
      }
    }
    return { data: {} };
  });

  return { read: () => cells };
}

const plan = {
  season: "2027-01",
  clanTag: "#2QG2C08UP",
  clanName: "Rising Doom",
  version: 1,
  rosterSize: 2,
  generatedFromRoundDay: 1,
  excludedPlayerTags: [],
  warningSummary: null,
  metadata: null,
  days: [
    {
      roundDay: 1,
      lineupSize: 1,
      locked: false,
      metadata: null,
      rows: [
        { playerTag: "#PYLQ0289", playerName: "Alpha", subbedOut: false, assignmentOrder: 0 },
        { playerTag: "#QGRJ2222", playerName: "Bravo", subbedOut: true, assignmentOrder: 1 },
      ],
    },
  ],
};

describe("CWL rotation export reuse", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps names and rotations in the sheet when an unchanged export is reused", async () => {
    const sheet = fakeGoogleSheets();
    vi.spyOn(cwlRotationService, "listActivePlanExports").mockResolvedValue([plan] as any);
    let saved: any = null;
    prismaMock.cwlRotationExport.findFirst.mockImplementation(async () => saved);
    prismaMock.cwlRotationExport.upsert.mockImplementation(async (args: any) => {
      saved = args.create;
    });

    await cwlRotationSheetService.exportActivePlans({ season: "2027-01" });
    const reused = await cwlRotationSheetService.exportActivePlans({ season: "2027-01" });

    expect(reused.reused).toBe(true);
    expect(sheet.read().slice(5)).toEqual([
      ["Member", "Player Tag", "Total Wars", "Day 1", "Day 2", "Day 3", "Day 4", "Day 5", "Day 6", "Day 7"],
      ["Alpha", "#PYLQ0289", "1", "IN", "OUT", "OUT", "OUT", "OUT", "OUT", "OUT"],
      ["Bravo", "#QGRJ2222", "0", "OUT", "OUT", "OUT", "OUT", "OUT", "OUT", "OUT"],
    ]);
  });
});
