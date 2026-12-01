/**
 * Year-end count (Chuy, 12/1): reading the Inventory - Technician Stock workbook into starting lines. Pure: the browser
 * turns the file into plain rows (`bookTabs`) and sends what `parseStockWorkbook` reads; nothing here touches the
 * database. Headers are found by name, never by position (the columns move between copies).
 */

export const SEED_TABS = ["Parts - Water Filters", "Accessories - Equipment", "Not Listed"];

/** Workbook column → the sheet it fills: "parts" is the Houston parts room, otherwise a tech's vehicle. Elias retired. */
export const SEED_COLUMNS: Record<string, string> = {
  Warehouse: "parts",
  "Ryan - #46": "Ryan Gloria",
  "Charles - E350": "Charles Foster",
  "Oliver - #24": "Oliver Garcia",
  "Josh - #26": "Joshua Harper",
  "Bill - DFW": "Bill McKinley",
  "Lance - SA/ATX": "Lance Oden",
};

export type SeedRow = { column: string; code: string; qty: number };
export type SeedProblem = { tab: string; row: number; column: string; code: string; value: string };

const norm = (v: unknown) => String(v ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/** The item tabs as rows of cells, the first sheet with each name. `utils` is SheetJS's `XLSX.utils`. */
export function bookTabs(
  book: { SheetNames: string[]; Sheets: Record<string, unknown> },
  utils: { sheet_to_json: (ws: never, opts: { header: 1; raw: true; defval: null }) => unknown[][] },
): Record<string, unknown[][]> {
  const out: Record<string, unknown[][]> = {};
  for (const name of book.SheetNames) {
    const tab = SEED_TABS.find((t) => norm(t) === norm(name));
    if (tab && !out[tab]) out[tab] = utils.sheet_to_json(book.Sheets[name] as never, { header: 1, raw: true, defval: null });
  }
  return out;
}

/** "PARTS:RAN23000066" and "PARTS : RAN23000066" are RAN23000066: the workbook's Item with its prefix dropped. */
export const seedCode = (raw: unknown): string => {
  const s = String(raw ?? "").trim();
  const i = s.lastIndexOf(":");
  return (i >= 0 ? s.slice(i + 1) : s).trim();
};

/**
 * The rows with stock: one per item, column and count above 0. A count cell that isn't a whole number ("l", "`",
 * "1`", "=-Q10") is listed as a problem and skipped, never guessed.
 */
export function parseStockWorkbook(tabs: Record<string, unknown[][]>): { rows: SeedRow[]; problems: SeedProblem[]; missingTabs: string[] } {
  const rows: SeedRow[] = [];
  const problems: SeedProblem[] = [];
  const missingTabs = SEED_TABS.filter((t) => !tabs[t]);
  const wanted = Object.keys(SEED_COLUMNS);
  for (const tab of SEED_TABS) {
    const grid = tabs[tab];
    if (!grid) continue;
    const headAt = grid.findIndex((r) => Array.isArray(r) && r.some((c) => norm(c) === "item"));
    if (headAt < 0) continue;
    const head = grid[headAt]!;
    const itemCol = head.findIndex((c) => norm(c) === "item");
    const cols = wanted.map((w) => ({ column: w, at: head.findIndex((c) => norm(c) === norm(w)) })).filter((c) => c.at >= 0);
    for (let i = headAt + 1; i < grid.length; i++) {
      const r = grid[i] ?? [];
      const code = seedCode(r[itemCol]);
      if (!code) continue;
      for (const { column, at } of cols) {
        const v = r[at];
        if (v == null || (typeof v === "string" && !v.trim())) continue;
        let qty: number | null = null;
        if (typeof v === "number") qty = Number.isInteger(v) && v >= 0 ? v : null;
        else if (/^\d{1,7}$/.test(String(v).trim())) qty = Number(String(v).trim());
        if (qty == null) {
          problems.push({ tab, row: i + 1, column, code, value: String(v) });
          continue;
        }
        if (qty > 0) rows.push({ column, code, qty });
      }
    }
  }
  return { rows, problems, missingTabs };
}
