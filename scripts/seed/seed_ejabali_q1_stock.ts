/**
 * seed_ejabali_q1_stock.ts — Ejabali Fashion Stores Q1 2026 stock count reconciliation
 *
 * Reads "FIRST QUARTER STOCK COUNT 2026.xlsx" (or any path passed as an
 * argument), matches every counted line to an existing EJBL-* product and sets
 * products.stock_quantity to the counted quantity. Unlike the earlier EJBL
 * seeds it does NOT wipe the catalogue: it updates matched products in place
 * and writes a reconciliation report for everything it could not match.
 *
 * EJBL has no supplier GRNs / transfers / returns, so sbu_stock for EJBL is
 * exactly the stock_quantity of active EJBL-* products.
 *
 * Sheet handling (layouts are verified against the header row before parsing):
 *   – Primary unit (Bundles / Rolls / QUANTITY) becomes stock_quantity.
 *   – Loose Yards / Inches (incl. text such as "19 Yards") are loaded as a
 *     separate "<name> (YARDS)" product, inches converted at 36 in = 1 yd.
 *   – Grouping columns (lace pattern, brand, hoodie colour, product name) are
 *     carried forward to the rows below them.
 *   – "TOTAL" rows and bare numbers equal to the running sum (subtotals) are
 *     skipped; when a subtotal disagrees with its rows, the rows win and the
 *     difference is reported. Any other bare number is loaded as an
 *     "UNLABELLED <block> <sheet>" product.
 *   – A blank quantity means out of stock: the product is set to 0 (kept active).
 *   – "OFFICE" sections are Ejabali stock held at the office; their quantities
 *     are added to the same product and flagged in the report.
 *   – Lines that resolve to the same product (same name, sizes in any order)
 *     are summed.
 *
 * Matching tiers (first hit wins, each line records which tier matched):
 *   exact   – same name ignoring case/whitespace
 *   tokens  – same words ignoring punctuation, "and", plurals and size order
 *   base    – same words ignoring sizes, only when unique on both sides
 *   subset  – workbook words are a subset of exactly one closest DB name
 * Non-exact matches should be eyeballed in the report.
 *
 * Duplicate DB products (same name) are collapsed: the primary product gets
 * the counted quantity, other duplicates holding stock are set to 0 so the
 * SBU total is not double-counted.
 *
 * Usage:
 *   npx tsx scripts/seed/seed_ejabali_q1_stock.ts [file.xlsx] [flags]
 *   npm run seed:ejabali:q1 -- [file.xlsx] [flags]
 *
 * Flags:
 *   (none)            Dry run — reads the DB, writes the report, changes nothing.
 *   --apply           Write the stock updates to the database.
 *   --create-missing  Create new EJBL-* products for unmatched counted lines
 *                     ("(YARDS)" and "UNLABELLED" products are always created).
 *   --zero-missing    Set stock to 0 for active EJBL products not in the count.
 *
 * Default Excel path: scripts/seed/ejabali_q1_inventory.xlsx
 * Reports: scripts/seed/reports/ejabali_q1_<timestamp>/
 *
 * Requires SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) and
 * SUPABASE_SERVICE_ROLE_KEY in .env
 */
import "dotenv/config";
import path from "path";
import fs from "fs";
import * as XLSX from "./workbook";
import { createClient } from "@supabase/supabase-js";

const DEFAULT_EXCEL_PATH = path.resolve("scripts/seed/ejabali_q1_inventory.xlsx");
const REPORT_ROOT = path.resolve("scripts/seed/reports");
const EJBL_CODE = "EJBL";
const DEFAULT_LOCATION = "N1";
const DEFAULT_LOW_STOCK = 1;
const PAGE_SIZE = 1000;
const BATCH_SIZE = 100;

const KNOWN_FLAGS = new Set(["--apply", "--create-missing", "--zero-missing"]);
const cliArgs = process.argv.slice(2);
const flags = new Set(cliArgs.filter((a) => a.startsWith("--")));
const unknownFlags = [...flags].filter((f) => !KNOWN_FLAGS.has(f));
if (unknownFlags.length > 0) {
  console.error(`Unknown flag(s): ${unknownFlags.join(", ")}`);
  console.error(`Valid flags: ${[...KNOWN_FLAGS].join(", ")}`);
  process.exit(1);
}
const APPLY = flags.has("--apply");
const CREATE_MISSING = flags.has("--create-missing");
const ZERO_MISSING = flags.has("--zero-missing");
const excelPath = path.resolve(cliArgs.find((a) => !a.startsWith("--")) ?? DEFAULT_EXCEL_PATH);

const supabaseUrl = (process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL)!;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;

if (!supabaseUrl || !serviceRoleKey) {
  console.error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in .env");
  process.exit(1);
}

const supabase = createClient(supabaseUrl, serviceRoleKey, {
  auth: { persistSession: false },
});

// ─── Sheet layouts ────────────────────────────────────────────────────────────

type NamePart = "group" | "code" | "colour";

interface BlockSpec {
  sheet: string;
  block: string;
  /** Header text each listed column must contain (case-insensitive). */
  expect: Record<number, RegExp>;
  group?: number;
  code?: number;
  colour?: number;
  sizes?: number;
  qty: number;
  yards?: number;
  inches?: number;
  note?: number;
  carryGroup?: boolean;
  carryColour?: boolean;
  /** Fields joined with " - " before the sheet name to build the product name. */
  parts: NamePart[];
  unit: string;
  /** Free-text names (patterns) that may be a shortened form of the DB name. */
  looseNames?: boolean;
}

const glitterBlock = (offset: number, label: string): BlockSpec => ({
  sheet: "GLITTER SHOES",
  block: label,
  expect: {
    [offset]: /NAME/,
    [offset + 1]: /CODE/,
    [offset + 2]: /SIZE/,
    [offset + 3]: /QUANTITY/,
  },
  group: offset,
  code: offset + 1,
  sizes: offset + 2,
  qty: offset + 3,
  carryGroup: true,
  parts: ["group", "code"],
  unit: "pair",
});

const colourSheet = (sheet: string, unit: string, qtyHeader: RegExp): BlockSpec => ({
  sheet,
  block: "MAIN",
  expect: { 0: /COLOUR/, 1: /SKU/, 2: qtyHeader },
  colour: 0,
  code: 1,
  qty: 2,
  parts: ["colour"],
  unit,
});

const SPECS: BlockSpec[] = [
  {
    sheet: "LACES",
    block: "MAIN",
    expect: { 0: /NAME/, 1: /SKU/, 2: /COLOUR/, 3: /BUNDLE/, 4: /YARD/, 5: /INCH/ },
    group: 0,
    code: 1,
    colour: 2,
    qty: 3,
    yards: 4,
    inches: 5,
    carryGroup: true,
    parts: ["group", "colour"],
    unit: "bundle",
  },
  {
    sheet: "ENGLISH LACES",
    block: "MAIN",
    expect: { 0: /COLOUR/, 1: /BUNDLE/ },
    colour: 0,
    qty: 1,
    parts: ["colour"],
    unit: "bundle",
  },
  {
    sheet: "ORGANZA",
    block: "MAIN",
    expect: { 0: /SKU/, 1: /COLOUR/, 2: /ROLL/, 3: /YARD/, 4: /INCH/ },
    code: 0,
    colour: 1,
    qty: 2,
    yards: 3,
    inches: 4,
    parts: ["colour"],
    unit: "roll",
  },
  {
    sheet: "LYCRA",
    block: "PLAIN",
    expect: { 0: /COLOUR/, 1: /SKU/, 2: /BUNDLE/ },
    colour: 0,
    code: 1,
    qty: 2,
    parts: ["colour"],
    unit: "bundle",
  },
  {
    sheet: "LYCRA",
    block: "PATTERNED",
    expect: { 7: /PATTERNED/, 8: /SKU/, 10: /BUNDLE/ },
    colour: 7,
    code: 8,
    qty: 10,
    parts: ["colour"],
    unit: "bundle",
    looseNames: true,
  },
  colourSheet("CREPE CHIFFON", "roll", /ROLL/),
  // Column D is unheaded but holds loose yardage as text ("19 Yards").
  { ...colourSheet("SATIN", "roll", /ROLL/), yards: 3 },
  colourSheet("TRIANGLE LACE", "roll", /ROLL/),
  {
    sheet: "CLUTCHES",
    block: "MAIN",
    expect: { 0: /SKU/, 1: /COLOUR/, 2: /QUANTITY/ },
    code: 0,
    colour: 1,
    qty: 2,
    parts: ["code", "colour"],
    unit: "unit",
  },
  {
    sheet: "COUTURE DRESSES",
    block: "MAIN",
    expect: { 0: /CODE/, 1: /COLOUR/, 2: /SIZE/, 3: /QUANTITY/ },
    code: 0,
    colour: 1,
    sizes: 2,
    qty: 3,
    parts: ["colour"],
    unit: "unit",
  },
  {
    sheet: "DESIGNER SHOES",
    block: "MAIN",
    expect: { 0: /NAME/, 1: /CODE/, 2: /SIZE/, 3: /QUANTITY/ },
    group: 0,
    code: 1,
    sizes: 2,
    qty: 3,
    carryGroup: true,
    parts: ["group", "code"],
    unit: "pair",
  },
  glitterBlock(0, "WSS"),
  glitterBlock(6, "BWS"),
  glitterBlock(12, "PHS"),
  {
    sheet: "PACKET SHIRTS",
    block: "MAIN",
    expect: { 0: /COLOUR/, 1: /SIZE/, 2: /QUANTITY/ },
    colour: 0,
    sizes: 1,
    qty: 2,
    parts: ["colour"],
    unit: "unit",
  },
  {
    sheet: "HOODIES",
    block: "MAIN",
    expect: { 0: /COLOUR/, 1: /SIZE/, 2: /QUANTITY/ },
    colour: 0,
    sizes: 1,
    qty: 2,
    carryColour: true,
    parts: ["colour"],
    unit: "unit",
  },
  {
    sheet: "ZECCA SUITS",
    block: "MAIN",
    expect: { 0: /PRODUCT/, 1: /COLOUR/, 2: /SKU/, 3: /SIZE/, 4: /QUANTITY/ },
    group: 0,
    colour: 1,
    code: 2,
    sizes: 3,
    qty: 4,
    carryGroup: true,
    parts: ["group", "colour"],
    unit: "unit",
  },
  {
    sheet: "OTHERS",
    block: "MAIN",
    expect: { 0: /PRODUCT/, 1: /COLOUR/, 2: /SIZE/, 3: /QUANTITY/ },
    group: 0,
    colour: 1,
    sizes: 2,
    qty: 3,
    note: 4,
    carryGroup: true,
    parts: ["group", "colour"],
    unit: "unit",
  },
];

const CATEGORIES = [...new Set(SPECS.map((s) => s.sheet))].sort((a, b) => b.length - a.length);

/**
 * Confirmed renames between the count sheet and existing DB product names.
 * Keys and values are full product names; matching is case-insensitive.
 */
const NAME_ALIASES: Record<string, string> = {
  "ANIMAL SKIN LYCRA": "Leopards skin LYCRA",
  "LEAF ROSE LYCRA": "Leaf rolls LYCRA",
};

// ─── Workbook parsing ─────────────────────────────────────────────────────────

type LineKind = "item" | "no_quantity" | "total_row" | "subtotal";

interface WorkbookLine {
  sheet: string;
  block: string;
  section: string;
  excelRow: number;
  group: string;
  code: string;
  colour: string;
  sizes: string;
  qty: number | null;
  rawQty: string;
  secondary: string;
  unit: string;
  note: string;
  /** Sheet arithmetic problems spotted while parsing. */
  check: string;
  kind: LineKind;
  name: string;
  /** True when the name may be a shortened form (missing colour, free-text pattern). */
  partialName: boolean;
  /** Lines synthesised from a sheet row; their products are always created if missing. */
  derived?: "yards" | "unlabelled";
  raw: string;
}

function text(v: unknown): string {
  if (v === null || v === undefined) return "";
  return String(v).replace(/\s+/g, " ").trim();
}

function toQty(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
  const s = text(v);
  return /^\d+(\.\d+)?$/.test(s) ? Math.round(parseFloat(s)) : null;
}

const hasLetters = (s: string) => /[a-z]/i.test(s);

function readSheetRows(ws: XLSX.WorkSheet): unknown[][] {
  if (!ws["!ref"]) return [];
  const range = XLSX.utils.decode_range(ws["!ref"]);
  // Read from A1 so array indices are absolute column/row positions.
  return XLSX.utils.sheet_to_json(ws, {
    header: 1,
    defval: null,
    blankrows: true,
    range: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: range.e }),
  });
}

function findHeaderRow(rows: unknown[][], spec: BlockSpec): number {
  for (let r = 0; r < Math.min(rows.length, 10); r++) {
    const row = rows[r] ?? [];
    const ok = Object.entries(spec.expect).every(([col, re]) =>
      re.test(text(row[Number(col)]).toUpperCase()),
    );
    if (ok) return r;
  }
  const first = (rows[0] ?? []).map((c) => `"${text(c)}"`).join(", ");
  throw new Error(
    `Sheet "${spec.sheet}" (${spec.block}) does not match the expected layout. First row: [${first}]`,
  );
}

function buildName(spec: BlockSpec, vals: Record<NamePart, string>, sizes: string): string {
  const parts = spec.parts.map((p) => vals[p]).filter(Boolean);
  let name = `${parts.join(" - ")} ${spec.sheet}`.trim();
  if (sizes) name += ` (${sizes})`;
  return name;
}

function parseBlock(rows: unknown[][], spec: BlockSpec): WorkbookLine[] {
  const headerRow = findHeaderRow(rows, spec);
  const cols = [
    spec.group,
    spec.code,
    spec.colour,
    spec.sizes,
    spec.qty,
    spec.yards,
    spec.inches,
    spec.note,
  ].filter((c): c is number => c !== undefined);
  const cell = (row: unknown[], col: number | undefined) =>
    col === undefined ? "" : text(row[col]);

  const lines: WorkbookLine[] = [];
  let section = "MAIN";
  let carriedGroup = "";
  let carriedColour = "";
  let running = 0;

  for (let r = headerRow + 1; r < rows.length; r++) {
    const row = rows[r] ?? [];
    const rawCells = cols.map((c) => text(row[c]));
    if (rawCells.every((c) => c === "")) continue;

    const ownGroup = cell(row, spec.group);
    const code = cell(row, spec.code);
    const ownColour = cell(row, spec.colour);
    const rawSizes = cell(row, spec.sizes);
    const sizes = /^n\/?a$/i.test(rawSizes) ? "" : rawSizes;
    const rawQty = cell(row, spec.qty);
    const qty = toQty(row[spec.qty]);
    // Yardage may be typed as text such as "19 Yards", in the yards or the primary column.
    const yardsText = (s: string) => s.match(/^(\d+(?:\.\d+)?)\s*(?:yards?|yds?)$/i);
    const yardsInQty = yardsText(rawQty) ?? yardsText(cell(row, spec.yards));
    const yards =
      toQty(spec.yards === undefined ? null : row[spec.yards]) ??
      (yardsInQty ? Math.round(parseFloat(yardsInQty[1])) : null);
    const inches = toQty(spec.inches === undefined ? null : row[spec.inches]);
    const secondary = [yards ? `${yards} yd` : "", inches ? `${inches} in` : ""]
      .filter(Boolean)
      .join(" ");

    const base: Omit<WorkbookLine, "kind" | "name" | "partialName"> = {
      sheet: spec.sheet,
      block: spec.block,
      section,
      excelRow: r + 1,
      group: ownGroup,
      code,
      colour: ownColour,
      sizes,
      qty,
      rawQty,
      secondary,
      unit: spec.unit,
      note: cell(row, spec.note),
      check: "",
      raw: rawCells.filter(Boolean).join(" | "),
    };

    if (/\bTOTAL\b/i.test(rawCells.join(" "))) {
      lines.push({ ...base, kind: "total_row", name: "", partialName: false });
      running = 0;
      continue;
    }

    const identifiers = [ownGroup, code, ownColour, sizes].filter(hasLetters);
    const isSectionHeader =
      qty === null && identifiers.length === 1 && /^office$/i.test(identifiers[0]);
    if (isSectionHeader) {
      section = identifiers[0].toUpperCase();
      continue;
    }

    if (ownGroup && hasLetters(ownGroup)) carriedGroup = ownGroup;
    if (ownColour && hasLetters(ownColour)) carriedColour = ownColour;

    if (identifiers.length === 0) {
      // Rows with nothing but "N/A" placeholders.
      if (qty === null) continue;
      // A bare number close to the running sum is the sheet's subtotal; the
      // individual rows are loaded, so a mistyped subtotal is only reported.
      const diff = qty - running;
      if (running > 0 && Math.abs(diff) <= Math.max(2, running * 0.05)) {
        const check = diff === 0 ? "" : `sheet total ${qty} ≠ rows ${running}; row quantities used`;
        lines.push({ ...base, kind: "subtotal", name: "", partialName: false, check });
        running = 0;
        continue;
      }
      // Otherwise it is a counted item whose description was left blank.
      const label = spec.block === "MAIN" ? spec.sheet : `${spec.block} ${spec.sheet}`;
      lines.push({
        ...base,
        kind: "item",
        name: `UNLABELLED ${label}`,
        partialName: false,
        derived: "unlabelled",
      });
      running += qty;
      continue;
    }

    const group = ownGroup || (spec.carryGroup ? carriedGroup : "");
    const colour = ownColour || (spec.carryColour ? carriedColour : "");
    const name = buildName(spec, { group, code, colour }, sizes);
    const vals: Record<NamePart, string> = { group, code, colour };
    const line: WorkbookLine = {
      ...base,
      group,
      colour,
      kind: qty === null ? "no_quantity" : "item",
      name,
      partialName: !!spec.looseNames || spec.parts.some((p) => !vals[p]),
    };
    lines.push(line);
    running += qty ?? 0;

    if (yards || inches) {
      // Loose yardage is stocked as a separate "(YARDS)" product; inches are
      // converted to yards (at least 1 yard so a remnant is never lost).
      const totalYards = Math.max(1, Math.round((yards ?? 0) + (inches ?? 0) / 36));
      lines.push({
        ...line,
        kind: "item",
        qty: totalYards,
        unit: "yard",
        name: `${name} (YARDS)`,
        partialName: false,
        derived: "yards",
      });
    }
  }
  return lines;
}

function parseWorkbook(filePath: string): WorkbookLine[] {
  const wb = XLSX.readFile(filePath);
  const sheetsByName = new Map(wb.SheetNames.map((n) => [n.trim().toUpperCase(), n]));
  const lines: WorkbookLine[] = [];

  for (const spec of SPECS) {
    const actual = sheetsByName.get(spec.sheet);
    if (!actual) throw new Error(`Sheet "${spec.sheet}" not found in workbook.`);
    lines.push(...parseBlock(readSheetRows(wb.Sheets[actual]), spec));
  }

  const handled = new Set(SPECS.map((s) => s.sheet));
  const ignored = wb.SheetNames.filter((n) => !handled.has(n.trim().toUpperCase()));
  if (ignored.length > 0) {
    console.warn(`  ⚠ Sheets with no parser (ignored): ${ignored.join(", ")}`);
  }
  return lines;
}

// ─── Name matching ────────────────────────────────────────────────────────────

function splitSizes(name: string): { base: string; sizes: string } {
  const trimmed = name.trim();
  if (!trimmed.endsWith(")")) return { base: trimmed, sizes: "" };
  let depth = 0;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    if (trimmed[i] === ")") depth++;
    else if (trimmed[i] === "(") depth--;
    if (depth === 0) {
      // Only a trailing group separated by a space is a size list,
      // e.g. "Cream( Ivory)" is part of the colour, "… (44, 46)" is sizes.
      if (i > 0 && trimmed[i - 1] === " ") {
        return { base: trimmed.slice(0, i).trim(), sizes: trimmed.slice(i + 1, -1).trim() };
      }
      break;
    }
  }
  return { base: trimmed, sizes: "" };
}

function singular(t: string): string {
  if (t.length > 4 && t.endsWith("sses")) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) return t.slice(0, -1);
  return t;
}

function wordTokens(s: string): string[] {
  return [
    ...new Set(
      s
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t && t !== "and")
        .map(singular),
    ),
  ].sort();
}

function sizeKey(sizes: string): string {
  return sizes
    .toLowerCase()
    .split(",")
    .map((s) => s.replace(/\s+/g, ""))
    .filter(Boolean)
    .sort()
    .join(",");
}

interface NameKeys {
  exact: string;
  base: string;
  tokens: string[];
  token: string;
  category: string | null;
}

function nameKeys(name: string): NameKeys {
  const { base, sizes } = splitSizes(name);
  const tokens = wordTokens(base);
  const baseKey = tokens.join(" ");
  const upper = base.toUpperCase();
  const category =
    CATEGORIES.find((c) => upper === c || upper.endsWith(` ${c}`)) ?? null;
  return {
    exact: name.toLowerCase().replace(/\s+/g, " ").trim(),
    base: baseKey,
    tokens,
    token: `${baseKey}|${sizeKey(sizes)}`,
    category,
  };
}

function similarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setB = new Set(b);
  const common = a.filter((t) => setB.has(t)).length;
  return (2 * common) / (a.length + b.length);
}

// ─── Database ─────────────────────────────────────────────────────────────────

interface DbProduct {
  id: string;
  name: string;
  sku: string;
  is_active: boolean;
  stock_quantity: number;
  keys: NameKeys;
}

function skuToNumber(sku: string): number {
  const m = sku.match(/^EJBL-(\d+)$/i);
  return m ? parseInt(m[1], 10) : 0;
}

function formatSku(n: number): string {
  return `${EJBL_CODE}-${String(n).padStart(3, "0")}`;
}

async function loadEjblProducts(): Promise<DbProduct[]> {
  const all: DbProduct[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("products")
      .select("id, name, sku, is_active, stock_quantity")
      .like("sku", `${EJBL_CODE}-%`)
      .order("sku")
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    for (const p of data ?? []) all.push({ ...p, keys: nameKeys(p.name) });
    if ((data ?? []).length < PAGE_SIZE) break;
  }
  return all;
}

/** Primary of a duplicate group: active first, then most stock, then oldest SKU. */
function rankProducts(group: DbProduct[]): DbProduct[] {
  return [...group].sort(
    (a, b) =>
      Number(b.is_active) - Number(a.is_active) ||
      b.stock_quantity - a.stock_quantity ||
      skuToNumber(a.sku) - skuToNumber(b.sku),
  );
}

// ─── Reconciliation ───────────────────────────────────────────────────────────

type MatchMethod = "alias" | "exact" | "tokens" | "base" | "subset";

interface CountedItem {
  name: string;
  keys: NameKeys;
  lines: WorkbookLine[];
  qty: number | null;
  method?: MatchMethod;
  primary?: DbProduct;
  duplicates: DbProduct[];
  suggestion: string;
  newSku?: string;
}

/** Items built only from yardage / unlabelled rows: never fuzzy-matched, always created. */
const isDerived = (item: CountedItem) => item.lines.every((l) => l.derived);

function groupCountedItems(lines: WorkbookLine[]): CountedItem[] {
  const byKey = new Map<string, CountedItem>();
  for (const line of lines) {
    if (line.kind !== "item" && line.kind !== "no_quantity") continue;
    const keys = nameKeys(line.name);
    let item = byKey.get(keys.token);
    if (!item) {
      item = { name: line.name, keys, lines: [], qty: null, duplicates: [], suggestion: "" };
      byKey.set(keys.token, item);
    }
    item.lines.push(line);
    if (line.qty !== null) item.qty = (item.qty ?? 0) + line.qty;
  }
  return [...byKey.values()];
}

function matchItems(items: CountedItem[], products: DbProduct[]) {
  const byToken = new Map<string, DbProduct[]>();
  const byExact = new Map<string, DbProduct[]>();
  for (const p of products) {
    byToken.set(p.keys.token, [...(byToken.get(p.keys.token) ?? []), p]);
    byExact.set(p.keys.exact, [...(byExact.get(p.keys.exact) ?? []), p]);
  }
  const claimedTokens = new Set<string>();

  const assign = (item: CountedItem, token: string, method: MatchMethod) => {
    const [primary, ...duplicates] = rankProducts(byToken.get(token) ?? []);
    item.primary = primary;
    item.duplicates = duplicates;
    item.method = method;
    claimedTokens.add(token);
  };

  const aliasTargets = new Map(
    Object.entries(NAME_ALIASES).map(([from, to]) => [nameKeys(from).token, nameKeys(to).token]),
  );
  for (const item of items) {
    const target = aliasTargets.get(item.keys.token);
    if (target && byToken.has(target)) assign(item, target, "alias");
  }
  for (const item of items) {
    if (!item.primary && byExact.has(item.keys.exact)) assign(item, item.keys.token, "exact");
  }
  for (const item of items) {
    if (!item.primary && byToken.has(item.keys.token) && !claimedTokens.has(item.keys.token)) {
      assign(item, item.keys.token, "tokens");
    }
  }

  const unclaimedTokensIn = (category: string | null) => {
    const tokens = new Map<string, DbProduct>();
    for (const p of products) {
      if (p.keys.category === category && !claimedTokens.has(p.keys.token)) {
        tokens.set(p.keys.token, p);
      }
    }
    return [...tokens.values()];
  };

  // base: same name but sizes differ. A single sized line maps to a single DB
  // product; several sized lines roll up only into a DB product with no sizes.
  const pendingByBase = new Map<string, CountedItem[]>();
  for (const item of items.filter((i) => !i.primary && i.keys.category && !isDerived(i))) {
    const key = `${item.keys.category}|${item.keys.base}`;
    pendingByBase.set(key, [...(pendingByBase.get(key) ?? []), item]);
  }
  for (const group of pendingByBase.values()) {
    const candidates = unclaimedTokensIn(group[0].keys.category).filter(
      (p) => p.keys.base === group[0].keys.base,
    );
    if (candidates.length !== 1) continue;
    const sizeless = candidates[0].keys.token.endsWith("|");
    if (group.length === 1 || sizeless) {
      for (const item of group) assign(item, candidates[0].keys.token, "base");
    }
  }

  // subset: a shortened sheet name (no colour, free-text pattern) whose words
  // are contained in a single closest DB name.
  const proposals = new Map<CountedItem, string>();
  const subsetPending = items.filter(
    (i) => !i.primary && i.keys.category && !isDerived(i) && i.lines.every((l) => l.partialName),
  );
  for (const item of subsetPending) {
    const candidates = unclaimedTokensIn(item.keys.category).filter((p) =>
      item.keys.tokens.every((t) => p.keys.tokens.includes(t)),
    );
    if (candidates.length === 0) continue;
    const extra = (p: DbProduct) => p.keys.tokens.length - item.keys.tokens.length;
    const best = Math.min(...candidates.map(extra));
    const closest = candidates.filter((p) => extra(p) === best);
    if (closest.length === 1) proposals.set(item, closest[0].keys.token);
  }
  const proposalCounts = new Map<string, number>();
  for (const token of proposals.values()) {
    proposalCounts.set(token, (proposalCounts.get(token) ?? 0) + 1);
  }
  for (const [item, token] of proposals) {
    if (proposalCounts.get(token) === 1) assign(item, token, "subset");
  }

  for (const item of items.filter((i) => !i.primary)) {
    const scored = unclaimedTokensIn(item.keys.category)
      .map((p) => ({ p, score: similarity(item.keys.tokens, p.keys.tokens) }))
      .filter((s) => s.score >= 0.4)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);
    item.suggestion = scored
      .map(({ p, score }) => `${p.name} [${p.sku}, qty ${p.stock_quantity}, ${score.toFixed(2)}]`)
      .join(" ; ");
  }

  return { claimedTokens, byToken };
}

// ─── Report helpers ───────────────────────────────────────────────────────────

function csv(rows: (string | number | boolean | null | undefined)[][]): string {
  const esc = (v: string | number | boolean | null | undefined) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  // BOM so Excel opens the file as UTF-8.
  return "\uFEFF" + rows.map((r) => r.map(esc).join(",")).join("\r\n") + "\r\n";
}

function mdTable(headers: string[], rows: (string | number)[][]): string {
  const clean = (v: string | number) => String(v).replace(/\|/g, "\\|");
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${r.map(clean).join(" | ")} |`),
  ].join("\n");
}

interface ProductChange {
  product: DbProduct;
  newQty: number;
  activate: boolean;
  reason: string;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  if (!fs.existsSync(excelPath)) {
    console.error(`\n✗ Excel file not found: ${excelPath}`);
    console.error(`  Save "FIRST QUARTER STOCK COUNT 2026.xlsx" as:`);
    console.error(`    scripts/seed/ejabali_q1_inventory.xlsx`);
    console.error(`  Or pass the path directly:`);
    console.error(`    npx tsx scripts/seed/seed_ejabali_q1_stock.ts "path/to/file.xlsx"`);
    process.exit(1);
  }

  console.log(`\nEjabali Q1 stock reconciliation — ${APPLY ? "APPLY" : "DRY RUN (no writes)"}`);
  console.log(`  Excel           : ${excelPath}`);
  console.log(`  Create missing  : ${CREATE_MISSING ? "yes" : "no"}`);
  console.log(`  Zero uncounted  : ${ZERO_MISSING ? "yes" : "no"}`);

  // ── 1. Parse workbook ──────────────────────────────────────────────────────
  console.log(`\n[1] Parsing workbook…`);
  const lines = parseWorkbook(excelPath);
  const items = groupCountedItems(lines);
  const kindCount = (k: LineKind) => lines.filter((l) => l.kind === k).length;
  console.log(
    `  ${lines.length} non-empty rows → ${kindCount("item")} counted, ${kindCount("no_quantity")} without quantity, ` +
      `${kindCount("total_row")} total rows, ${kindCount("subtotal")} subtotals`,
  );
  console.log(`  ${items.length} distinct products after combining duplicate lines`);

  // ── 2. Load DB ─────────────────────────────────────────────────────────────
  console.log(`\n[2] Loading EJBL products…`);
  const { data: sbu, error: sbuErr } = await supabase
    .from("sbus")
    .select("id, name")
    .eq("code", EJBL_CODE)
    .single();
  if (sbuErr) throw sbuErr;
  const products = await loadEjblProducts();
  console.log(
    `  ${sbu.name}: ${products.length} EJBL-* products (${products.filter((p) => p.is_active).length} active)`,
  );

  // ── 3. Match ───────────────────────────────────────────────────────────────
  console.log(`\n[3] Matching counted lines to products…`);
  const { claimedTokens } = matchItems(items, products);
  const matched = items.filter((i) => i.primary);
  const unmatched = items.filter((i) => !i.primary);
  for (const m of ["alias", "exact", "tokens", "base", "subset"] as MatchMethod[]) {
    console.log(`  ${m.padEnd(7)}: ${matched.filter((i) => i.method === m).length}`);
  }
  console.log(`  unmatched: ${unmatched.length}`);

  // ── 4. Plan changes ────────────────────────────────────────────────────────
  const changes = new Map<string, ProductChange>();
  const plan = (product: DbProduct, newQty: number, activate: boolean, reason: string) => {
    if (product.stock_quantity === newQty && (!activate || product.is_active)) return;
    changes.set(product.id, { product, newQty, activate, reason });
  };

  // Several sheet products can roll up into one DB product (base tier), so sum first.
  // A blank count means the item is out of stock: it is set to 0 but kept active.
  const counted = new Map<string, { product: DbProduct; qty: number; methods: Set<string> }>();
  for (const item of matched) {
    const entry = counted.get(item.primary!.id) ?? {
      product: item.primary!,
      qty: 0,
      methods: new Set<string>(),
    };
    entry.qty += item.qty ?? 0;
    entry.methods.add(item.qty === null ? `${item.method} blank→0` : item.method!);
    counted.set(item.primary!.id, entry);
  }
  for (const { product, qty, methods } of counted.values()) {
    plan(product, qty, true, `counted (${[...methods].join("+")})`);
  }
  for (const item of matched) {
    for (const dup of item.duplicates) {
      if (dup.stock_quantity > 0 && !counted.has(dup.id)) {
        plan(dup, 0, false, `duplicate of ${item.primary!.sku}`);
      }
    }
  }

  const uncountedWithStock = products.filter(
    (p) => p.is_active && p.stock_quantity > 0 && !claimedTokens.has(p.keys.token),
  );
  if (ZERO_MISSING) {
    for (const p of uncountedWithStock) plan(p, 0, false, "not in Q1 count");
  }

  let nextSku = products.reduce((max, p) => Math.max(max, skuToNumber(p.sku)), 0) + 1;
  const creates = unmatched.filter((i) => isDerived(i) || CREATE_MISSING);
  const now = new Date().toISOString();
  const inserts = creates.map((item) => {
    item.newSku = formatSku(nextSku++);
    const first = item.lines[0];
    const qty = item.qty ?? 0;
    const codes = [...new Set(item.lines.map((l) => l.code).filter(Boolean))];
    const detail =
      first.derived === "yards"
        ? ` loose yardage (${item.lines.map((l) => l.secondary).join(", ")})`
        : first.derived === "unlabelled"
          ? ` unlabelled row ${first.excelRow}`
          : "";
    return {
      name: item.name,
      sku: item.newSku,
      description: `Q1 2026 stock count — ${first.sheet}${detail}${codes.length ? ` (code ${codes.join(", ")})` : ""}`,
      unit_of_measure: first.unit,
      stock_quantity: qty,
      low_stock_threshold: Math.max(DEFAULT_LOW_STOCK, Math.round(qty * 0.1)),
      warehouse_location: DEFAULT_LOCATION,
      is_active: true,
      updated_at: now,
    };
  });

  // ── 5. Report ──────────────────────────────────────────────────────────────
  const stamp = now.replace(/[:.]/g, "-");
  const reportDir = path.join(REPORT_ROOT, `ejabali_q1_${stamp}`);
  fs.mkdirSync(reportDir, { recursive: true });

  const itemByLine = new Map<WorkbookLine, CountedItem>();
  for (const item of items) for (const l of item.lines) itemByLine.set(l, item);
  const finalQty = (p: DbProduct) => changes.get(p.id)?.newQty ?? p.stock_quantity;

  const lineStatus = (l: WorkbookLine, item?: CountedItem): string => {
    if (l.kind === "total_row") return "skipped_total_row";
    if (l.kind === "subtotal") return l.check ? "skipped_subtotal_mismatch" : "skipped_subtotal";
    if (!item) return "unknown";
    if (item.primary) return l.kind === "no_quantity" ? "matched_blank_set_0" : "matched";
    if (item.newSku) return l.kind === "no_quantity" ? "created_blank_0" : "created";
    return l.kind === "no_quantity" ? "unmatched_no_quantity" : "unmatched";
  };

  fs.writeFileSync(
    path.join(reportDir, "workbook_lines.csv"),
    csv([
      [
        "status", "match_method", "sheet", "block", "section", "excel_row", "group", "code",
        "colour", "sizes", "quantity", "raw_quantity", "unit", "yards_inches",
        "note", "sheet_check", "product_name", "lines_combined", "combined_quantity", "sku",
        "db_name", "db_qty_before", "db_qty_after", "suggested_db_match", "raw_cells",
      ],
      ...lines.map((l) => {
        const item = itemByLine.get(l);
        const p = item?.primary;
        return [
          lineStatus(l, item), item?.method ?? "", l.sheet, l.block, l.section, l.excelRow,
          l.group, l.code, l.colour, l.sizes, l.qty, l.rawQty, l.unit, l.secondary, l.note, l.check,
          l.name, item?.lines.length ?? "", item?.qty ?? "", p?.sku ?? item?.newSku ?? "",
          p?.name ?? "", p?.stock_quantity ?? "", p ? finalQty(p) : (item?.newSku ? item.qty : ""),
          item?.suggestion ?? "", l.raw,
        ];
      }),
    ]),
  );

  fs.writeFileSync(
    path.join(reportDir, "db_changes.csv"),
    csv([
      ["sku", "name", "qty_before", "qty_after", "was_active", "is_active_after", "reason"],
      ...[...changes.values()].map((c) => [
        c.product.sku, c.product.name, c.product.stock_quantity, c.newQty,
        c.product.is_active, c.activate || c.product.is_active, c.reason,
      ]),
      ...inserts.map((p) => [p.sku, p.name, "", p.stock_quantity, "", true, "created (unmatched count line)"]),
    ]),
  );

  const itemTokensByCategory = new Map<string | null, CountedItem[]>();
  for (const item of items) {
    itemTokensByCategory.set(item.keys.category, [
      ...(itemTokensByCategory.get(item.keys.category) ?? []),
      item,
    ]);
  }
  fs.writeFileSync(
    path.join(reportDir, "db_not_in_count.csv"),
    csv([
      ["sku", "name", "category", "stock_quantity", "action", "closest_workbook_line"],
      ...uncountedWithStock.map((p) => {
        const best = (itemTokensByCategory.get(p.keys.category) ?? [])
          .map((i) => ({ i, score: similarity(p.keys.tokens, i.keys.tokens) }))
          .sort((a, b) => b.score - a.score)[0];
        return [
          p.sku, p.name, p.keys.category ?? "", p.stock_quantity,
          ZERO_MISSING ? "zeroed" : "left unchanged",
          best && best.score >= 0.4 ? `${best.i.name} (qty ${best.i.qty ?? "-"}, ${best.score.toFixed(2)})` : "",
        ];
      }),
    ]),
  );

  // Per-category totals: what the count says vs DB before / after.
  const categoryRows = CATEGORIES.slice()
    .sort((a, b) => SPECS.findIndex((s) => s.sheet === a) - SPECS.findIndex((s) => s.sheet === b))
    .map((cat) => {
      const catItems = items.filter((i) => i.keys.category === cat);
      const primaryItems = catItems.filter((i) => !i.lines.every((l) => l.derived === "yards"));
      const yardItems = catItems.filter((i) => i.lines.every((l) => l.derived === "yards"));
      const counted = primaryItems.reduce((s, i) => s + (i.qty ?? 0), 0);
      const loaded =
        primaryItems.filter((i) => i.primary || i.newSku).reduce((s, i) => s + (i.qty ?? 0), 0);
      const yardsLoaded =
        yardItems.filter((i) => i.primary || i.newSku).reduce((s, i) => s + (i.qty ?? 0), 0);
      const catProducts = products.filter((p) => p.keys.category === cat);
      const before = catProducts.filter((p) => p.is_active).reduce((s, p) => s + p.stock_quantity, 0);
      const after =
        catProducts
          .filter((p) => p.is_active || changes.get(p.id)?.activate)
          .reduce((s, p) => s + finalQty(p), 0) +
        inserts.filter((p) => nameKeys(p.name).category === cat).reduce((s, p) => s + p.stock_quantity, 0);
      const missing = catItems.filter((i) => !i.primary && !i.newSku && (i.qty ?? 0) > 0).length;
      return [cat, counted, loaded, counted - loaded, missing, yardsLoaded, before, after];
    });
  const totals = categoryRows.reduce(
    (acc, r) => acc.map((v, i) => (i === 0 ? v : Number(v) + Number(r[i]))),
    ["**TOTAL**", 0, 0, 0, 0, 0, 0, 0] as (string | number)[],
  );

  const attention = lines.filter((l) => {
    const status = lineStatus(l, itemByLine.get(l));
    return status !== "matched" && status !== "created" && status !== "unmatched";
  });
  const fuzzy = matched.filter((i) => i.method !== "exact" && i.method !== "tokens");
  const yardLines = lines.filter((l) => l.derived === "yards");
  const unlabelled = lines.filter((l) => l.derived === "unlabelled");
  const sheetChecks = lines.filter((l) => l.check);
  const office = lines.filter((l) => l.section !== "MAIN" && l.kind === "item" && !l.derived);
  const aggregated = items.filter((i) => i.lines.length > 1);
  const skuOf = (l: WorkbookLine) => {
    const item = itemByLine.get(l);
    return item?.primary?.sku ?? item?.newSku ?? "not created";
  };

  const summary = [
    `# Ejabali Q1 2026 stock reconciliation`,
    ``,
    `- Mode: **${APPLY ? "APPLIED" : "DRY RUN — nothing written"}**`,
    `- Generated: ${now}`,
    `- Workbook: \`${excelPath}\``,
    `- Flags: create-missing=${CREATE_MISSING}, zero-missing=${ZERO_MISSING}`,
    `- Workbook rows: ${lines.length} (counted ${kindCount("item")} incl. ${yardLines.length} yardage + ${unlabelled.length} unlabelled, blank quantity ${kindCount("no_quantity")}, total rows ${kindCount("total_row")}, subtotals ${kindCount("subtotal")})`,
    `- Distinct counted products: ${items.length} → matched ${matched.length}, unmatched ${unmatched.length}${creates.length ? ` (created ${creates.length})` : ""}`,
    `- DB products to update: ${changes.size}; products to create: ${inserts.length}`,
    `- Blank quantities are treated as out of stock (0, product kept active).`,
    ``,
    `## Totals by sheet`,
    ``,
    `Counted / Loaded are in the sheet's primary unit (bundles, rolls, pieces). Loose yards are`,
    `loaded as separate "(YARDS)" products and shown in their own column; "DB after" includes them.`,
    ``,
    mdTable(
      ["Sheet", "Counted", "Loaded", "Not loaded", "Unmatched products", "Yards loaded", "DB before", "DB after"],
      [...categoryRows, totals],
    ),
    ``,
    `## Sheet arithmetic problems (${sheetChecks.length})`,
    ``,
    mdTable(
      ["Sheet", "Block", "Row", "Problem"],
      sheetChecks.map((l) => [l.sheet, l.block, l.excelRow, l.check]),
    ),
    ``,
    `## Not caught — counted products with no DB match (${unmatched.filter((i) => !i.newSku).length})`,
    ``,
    mdTable(
      ["Product name (as built from sheet)", "Qty", "Sheet rows", "Closest DB product"],
      unmatched
        .filter((i) => !i.newSku)
        .map((i) => [
          i.name,
          i.qty ?? "—",
          i.lines.map((l) => l.excelRow).join(", "),
          i.suggestion || "—",
        ]),
    ),
    ``,
    `## Fuzzy matches to verify (${fuzzy.length})`,
    ``,
    mdTable(
      ["Workbook", "Matched DB product", "Method", "Qty"],
      fuzzy.map((i) => [i.name, `${i.primary!.name} [${i.primary!.sku}]`, i.method!, i.qty ?? "—"]),
    ),
    ``,
    `## Rows skipped or with a blank quantity (${attention.length})`,
    ``,
    `Total/subtotal rows are skipped because the rows above them are already loaded.`,
    `Blank quantities set the product to 0 (out of stock).`,
    ``,
    mdTable(
      ["Sheet", "Row", "Status", "Raw cells", "DB product (qty after)"],
      attention.map((l) => {
        const p = itemByLine.get(l)?.primary;
        return [
          l.sheet,
          l.excelRow,
          lineStatus(l, itemByLine.get(l)),
          l.raw,
          p ? `${p.sku} ${p.name} (${finalQty(p)})` : "—",
        ];
      }),
    ),
    ``,
    `## Loose yards / inches loaded as "(YARDS)" products (${yardLines.length})`,
    ``,
    `Inches are converted at 36 in = 1 yd and rounded (minimum 1 yd).`,
    ``,
    mdTable(
      ["Sheet", "Row", "Product", "Sheet yards / inches", "Yards loaded", "SKU"],
      yardLines.map((l) => [l.sheet, l.excelRow, l.name, l.secondary, l.qty ?? "—", skuOf(l)]),
    ),
    ``,
    `## Unlabelled counted rows (${unlabelled.length})`,
    ``,
    mdTable(
      ["Sheet", "Block", "Row", "Product", "Qty", "SKU"],
      unlabelled.map((l) => [l.sheet, l.block, l.excelRow, l.name, l.qty ?? "—", skuOf(l)]),
    ),
    ``,
    `## OFFICE stock added to the product total (${office.length} rows)`,
    ``,
    mdTable(
      ["Sheet", "Row", "Product", "Qty"],
      office.map((l) => [l.sheet, l.excelRow, l.name, l.qty ?? "—"]),
    ),
    ``,
    `## Sheet lines combined into one product (${aggregated.length})`,
    ``,
    mdTable(
      ["Product", "Rows", "Codes", "Total qty"],
      aggregated.map((i) => [
        i.name,
        i.lines.map((l) => `${l.section === "MAIN" ? "" : `${l.section} `}${l.excelRow}`).join(", "),
        [...new Set(i.lines.map((l) => l.code).filter(Boolean))].join(", ") || "—",
        i.qty ?? "—",
      ]),
    ),
    ``,
    `## Active DB products with stock that are not in the count (${uncountedWithStock.length})`,
    ``,
    ZERO_MISSING
      ? `These were set to 0 (--zero-missing). See db_not_in_count.csv.`
      : `Left unchanged. Re-run with --zero-missing to set them to 0. See db_not_in_count.csv.`,
    ``,
    mdTable(
      ["SKU", "Name", "Qty"],
      uncountedWithStock.map((p) => [p.sku, p.name, p.stock_quantity]),
    ),
    ``,
    `## Files`,
    ``,
    `- \`workbook_lines.csv\` — every non-empty workbook row with its status and match`,
    `- \`db_changes.csv\` — every product update/insert ${APPLY ? "applied" : "that --apply would make"}`,
    `- \`db_not_in_count.csv\` — active EJBL products holding stock that the count does not mention`,
    ``,
  ].join("\n");
  fs.writeFileSync(path.join(reportDir, "summary.md"), summary);

  console.log(`\n[4] Planned changes`);
  console.log(`  Products updated          : ${changes.size}`);
  console.log(`  Products created          : ${inserts.length}`);
  console.log(`  Unmatched counted products: ${unmatched.length - creates.length}`);
  console.log(`  Uncounted DB stock rows   : ${uncountedWithStock.length}${ZERO_MISSING ? " (zeroed)" : ""}`);
  console.log(`  Report                    : ${reportDir}`);

  // ── 6. Apply ───────────────────────────────────────────────────────────────
  if (!APPLY) {
    console.log(`\nDry run complete — no changes written. Re-run with --apply to update the database.`);
    return;
  }

  console.log(`\n[5] Writing changes…`);
  const updates = [...changes.values()].map((c) => ({
    sku: c.product.sku,
    name: c.product.name,
    stock_quantity: c.newQty,
    is_active: c.activate || c.product.is_active,
    updated_at: now,
  }));
  for (let i = 0; i < updates.length; i += BATCH_SIZE) {
    const { error } = await supabase
      .from("products")
      .upsert(updates.slice(i, i + BATCH_SIZE), { onConflict: "sku" });
    if (error) throw error;
  }
  console.log(`  Updated ${updates.length} product(s)`);

  for (let i = 0; i < inserts.length; i += BATCH_SIZE) {
    const { error } = await supabase.from("products").insert(inserts.slice(i, i + BATCH_SIZE));
    if (error) throw error;
  }
  if (inserts.length > 0) console.log(`  Created ${inserts.length} product(s)`);

  let viewTotal = 0;
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("sbu_stock")
      .select("quantity")
      .eq("sbu_code", EJBL_CODE)
      .order("product_id")
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    viewTotal += (data ?? []).reduce((s, r) => s + (r.quantity ?? 0), 0);
    if ((data ?? []).length < PAGE_SIZE) break;
  }
  console.log(`\n✓ Done. sbu_stock total for ${EJBL_CODE} is now ${viewTotal.toLocaleString()}.`);
}

main().catch((err) => {
  console.error("\n✗ Seed failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
