/**
 * insert_labambam_missing_items.ts
 *
 * Inserts ONLY the Labambam (LBMB) items that are confirmed missing from the
 * products table. Existing products, GRNs and stock quantities are never
 * modified, deactivated or deleted.
 *
 * Input: scripts/seed/labambam_confirmed_missing.csv, or another CSV path as the\n *        first non-flag argument (e.g. scripts/seed/labambam_text_qty_items.csv)
 *   columns: source_row,name,quantity,unit_of_measure[,description]  (extra columns ignored)
 *   Edit the CSV (names, quantities) before applying.
 *
 * Behaviour:
 *   – Skips any row whose name already exists on an LBMB-* product
 *     (case/punctuation-insensitive), so re-running is safe.
 *   – Assigns the next free LBMB-NNN SKU (after the highest numeric LBMB SKU).
 *   – Dry-run by default; nothing is written unless --apply is passed.
 *
 * Usage:
 *   npm run insert:labambam:missing              (dry run)
 *   npm run seed:backup && npm run insert:labambam:missing -- --apply\n *   npm run insert:labambam:missing -- path/to/other.csv [--apply]
 *
 * Requires SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) and
 * SUPABASE_SERVICE_ROLE_KEY in .env
 */
import "dotenv/config";
import fs from "fs";
import path from "path";
import { createClient } from "@supabase/supabase-js";

const DEFAULT_CSV = "scripts/seed/labambam_confirmed_missing.csv";
const CSV_PATH = path.resolve(process.argv.slice(2).find((a) => !a.startsWith("--")) ?? DEFAULT_CSV);
const LBMB_CODE = "LBMB";
const DEFAULT_UOM = "unit";
const DEFAULT_LOCATION = "A1";

const supabaseUrl = (process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL)!;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
if (!supabaseUrl || !serviceRoleKey) {
  console.error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in .env");
  process.exit(1);
}
const supabase = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });

interface Row {
  sourceRow: string;
  name: string;
  quantity: number;
  uom: string;
  description: string | null;
}

/** Minimal CSV parser supporting quoted fields and escaped quotes. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"' && src[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        inQuotes = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((f) => f.trim() !== "")) rows.push(row);
      row = [];
    } else {
      field += c;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    if (row.some((f) => f.trim() !== "")) rows.push(row);
  }
  return rows;
}

const normName = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

function readRows(): Row[] {
  if (!fs.existsSync(CSV_PATH)) {
    console.error(`✗ CSV not found: ${CSV_PATH}`);
    process.exit(1);
  }
  const [header, ...data] = parseCsv(fs.readFileSync(CSV_PATH, "utf8"));
  const col = (n: string) => header.findIndex((h) => h.trim().toLowerCase() === n);
  const iRow = col("source_row");
  const iName = col("name");
  const iQty = col("quantity");
  const iUom = col("unit_of_measure");
  const iDesc = col("description");
  if (iName === -1 || iQty === -1) {
    console.error('✗ CSV must have "name" and "quantity" columns');
    process.exit(1);
  }

  const rows: Row[] = [];
  for (const r of data) {
    const name = (r[iName] ?? "").trim();
    const quantity = Number(r[iQty]);
    if (!name) continue;
    if (!Number.isInteger(quantity) || quantity < 0) {
      console.error(`✗ Invalid quantity "${r[iQty]}" for "${name}"`);
      process.exit(1);
    }
    rows.push({
      sourceRow: iRow >= 0 ? (r[iRow] ?? "").trim() : "",
      name,
      quantity,
      uom: (iUom >= 0 ? (r[iUom] ?? "").trim() : "") || DEFAULT_UOM,
      description: (iDesc >= 0 ? (r[iDesc] ?? "").trim() : "") || null,
    });
  }
  return rows;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const rows = readRows();
  console.log(`\nRead ${rows.length} rows from ${path.relative(process.cwd(), CSV_PATH)}`);

  const { data: existing, error } = await supabase
    .from("products")
    .select("name, sku")
    .like("sku", `${LBMB_CODE}-%`);
  if (error) throw error;

  const existingNames = new Set((existing ?? []).map((p) => normName(p.name)));
  const maxSku = (existing ?? []).reduce((max, p) => {
    const m = p.sku.match(/^LBMB-(\d+)$/i);
    return m ? Math.max(max, parseInt(m[1], 10)) : max;
  }, 0);

  let next = maxSku + 1;
  const seen = new Set<string>();
  const toInsert: Record<string, unknown>[] = [];
  const skipped: string[] = [];

  for (const r of rows) {
    const key = normName(r.name);
    if (existingNames.has(key) || seen.has(key)) {
      skipped.push(`${r.name} (row ${r.sourceRow || "?"})`);
      continue;
    }
    seen.add(key);
    const sku = `${LBMB_CODE}-${String(next++).padStart(3, "0")}`;
    toInsert.push({
      name: r.name,
      sku,
      description: r.description,
      unit_of_measure: r.uom,
      stock_quantity: r.quantity,
      low_stock_threshold: Math.max(1, Math.round(r.quantity * 0.1)),
      unit_cost: null,
      warehouse_location: DEFAULT_LOCATION,
      is_active: true,
    });
  }

  console.log(`\nWill insert ${toInsert.length} new products:`);
  for (const p of toInsert) console.log(`  ${p.sku}  qty=${p.stock_quantity}  ${p.name}`);
  if (skipped.length > 0) {
    console.log(`\nSkipped ${skipped.length} (name already exists / duplicate in CSV):`);
    for (const s of skipped) console.log(`  ${s}`);
  }

  if (!apply) {
    console.log("\nDry run only. Re-run with --apply to insert.");
    return;
  }
  if (toInsert.length === 0) {
    console.log("\nNothing to insert.");
    return;
  }

  // Plain insert (not upsert): a SKU collision fails instead of overwriting a product.
  const { data: inserted, error: insErr } = await supabase
    .from("products")
    .insert(toInsert)
    .select("id");
  if (insErr) throw insErr;
  console.log(`\n✓ Inserted ${(inserted ?? []).length} products.`);
}

main().catch((err) => {
  console.error("\n✗ Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});

