/**
 * seed_leopards_hill_stock.ts — Bounty Wholesale (BNTY) Leopard's Hill stock seed
 *
 * Loads "LEOPARD HILL FOR IT DEPT.xlsx" (columns: item code | PRODUCT DESCRIPTION | QTY).
 *
 *   – Product name is "<item code> - <description>" (description only when no code).
 *   – Whitespace / line breaks in descriptions are collapsed.
 *   – Rows with no description or no quantity are skipped.
 *   – Duplicate names are merged (quantities summed).
 *   – Existing BNTY-* products are zeroed/deactivated, then the sheet is upserted
 *     (SKUs are preserved for products matched by name).
 *   – Warehouse location: D1
 *
 * Usage:
 *   npx tsx scripts/seed/seed_leopards_hill_stock.ts [path/to/file.xlsx]
 *   npm run seed:leopards:stock
 *
 *   Default Excel path: scripts/seed/leopards_hill_inventory.xlsx
 *
 * Requires SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) and
 * SUPABASE_SERVICE_ROLE_KEY in .env
 */
import "dotenv/config";
import path from "path";
import fs from "fs";
import * as XLSX from "./workbook";
import { createClient } from "@supabase/supabase-js";

const DEFAULT_EXCEL_PATH = path.resolve("scripts/seed/leopards_hill_inventory.xlsx");
const BNTY_CODE = "BNTY";
const BNTY_NAME = "Bounty Wholesale";
const DEFAULT_UOM = "unit";
const WAREHOUSE_LOCATION = "D1";
const DEFAULT_LOW_STOCK = 1;

const supabaseUrl = (process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL)!;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;

if (!supabaseUrl || !serviceRoleKey) {
  console.error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in .env");
  process.exit(1);
}

const supabase = createClient(supabaseUrl, serviceRoleKey, {
  auth: { persistSession: false },
});

interface ParsedRow {
  name: string;
  stock_quantity: number;
}

interface ExistingProduct {
  id: string;
  name: string;
  sku: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function detectColumn(headers: string[], patterns: string[]): number {
  const norm = headers.map((h) => h.toLowerCase().trim());
  for (const pat of patterns) {
    const idx = norm.findIndex((h) => h === pat);
    if (idx !== -1) return idx;
  }
  for (const pat of patterns) {
    const idx = norm.findIndex((h) => h.includes(pat));
    if (idx !== -1) return idx;
  }
  return -1;
}

function clean(val: unknown): string {
  return String(val ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseQty(val: unknown): number | null {
  const n = parseFloat(String(val ?? "").replace(/,/g, ""));
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

// ─── Excel parser ─────────────────────────────────────────────────────────────

function parseExcel(filePath: string): ParsedRow[] {
  console.log(`\n[Excel] Reading: ${filePath}`);
  const wb = XLSX.readFile(filePath);
  if (wb.SheetNames.length === 0) throw new Error("Excel file contains no sheets.");

  const all: ParsedRow[] = [];

  for (const sheetName of wb.SheetNames) {
    console.log(`\n  Sheet: "${sheetName}"`);
    const rows: unknown[][] = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], {
      header: 1,
      defval: null,
    });
    if (rows.length === 0) {
      console.log("    (empty)");
      continue;
    }

    const headers = (rows[0] ?? []).map((h) => clean(h));
    console.log(`    Headers: [${headers.map((h) => `"${h}"`).join(", ")}]`);

    const colName = detectColumn(headers, ["product description", "description", "name", "item"]);
    const colQty = detectColumn(headers, ["qty", "quantity", "stock", "balance"]);
    // The code column has a blank header in the source file — it is the column before the name.
    const colCodeNamed = detectColumn(headers, ["item no", "item code", "code", "sku"]);
    const colCode = colCodeNamed >= 0 ? colCodeNamed : colName > 0 ? colName - 1 : -1;

    if (colName < 0 || colQty < 0) {
      console.log(`    SKIP: name column (${colName}) or qty column (${colQty}) not found`);
      continue;
    }
    console.log(`    Code → col ${colCode}, Name → col ${colName}, Qty → col ${colQty}`);

    let parsed = 0;
    let skipped = 0;
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i] ?? [];
      const description = clean(row[colName]);
      const code = colCode >= 0 ? clean(row[colCode]) : "";
      const qty = parseQty(row[colQty]);

      if (!description || qty === null || /total/i.test(description)) {
        if (description || code) skipped++;
        continue;
      }

      all.push({
        name: code ? `${code} - ${description}` : description,
        stock_quantity: qty,
      });
      parsed++;
    }
    console.log(`    → ${parsed} row(s) parsed, ${skipped} skipped`);
  }

  return all;
}

// ─── SKU helpers ──────────────────────────────────────────────────────────────

function skuToNumber(sku: string): number {
  const m = sku.match(new RegExp(`^${BNTY_CODE}-(\\d+)$`, "i"));
  return m ? parseInt(m[1], 10) : 0;
}

function formatSku(n: number): string {
  return `${BNTY_CODE}-${String(n).padStart(4, "0")}`;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const excelPath = process.argv[2] ?? DEFAULT_EXCEL_PATH;

  if (!fs.existsSync(excelPath)) {
    console.error(`\n✗ Excel file not found: ${excelPath}`);
    console.error(
      `  Save "LEOPARD HILL FOR IT DEPT.xlsx" as scripts/seed/leopards_hill_inventory.xlsx`,
    );
    console.error(
      `  Or pass the path: npx tsx scripts/seed/seed_leopards_hill_stock.ts "path/to/file.xlsx"`,
    );
    process.exit(1);
  }

  const excelRows = parseExcel(excelPath);
  if (excelRows.length === 0) {
    console.error("\n✗ No valid product rows found. Check column mapping output above.");
    process.exit(1);
  }

  console.log(`\n[1] Upserting SBU…`);
  const { data: sbuData, error: sbuError } = await supabase
    .from("sbus")
    .upsert({ name: BNTY_NAME, code: BNTY_CODE, is_active: true }, { onConflict: "code" })
    .select("id, code")
    .single();
  if (sbuError) throw sbuError;
  const bntyId = sbuData.id;
  console.log(`  "${BNTY_NAME}" (${BNTY_CODE}) — id: ${bntyId}`);

  console.log(`\n[2] Loading existing ${BNTY_CODE} products…`);
  const { data: existingProducts, error: existErr } = await supabase
    .from("products")
    .select("id, name, sku")
    .like("sku", `${BNTY_CODE}-%`);
  if (existErr) throw existErr;
  const existing = (existingProducts ?? []) as ExistingProduct[];
  console.log(`  Found ${existing.length} existing ${BNTY_CODE}-* products`);

  if (existing.length > 0) {
    console.log(`\n[3] Deactivating existing ${BNTY_CODE} stock…`);
    const { error: zeroErr } = await supabase
      .from("products")
      .update({ stock_quantity: 0, is_active: false, updated_at: new Date().toISOString() })
      .like("sku", `${BNTY_CODE}-%`);
    if (zeroErr) throw zeroErr;
    console.log(`  Zeroed and deactivated ${existing.length} products`);
  } else {
    console.log(`\n[3] No existing ${BNTY_CODE} products to deactivate`);
  }

  console.log(`\n[4] Clearing ${BNTY_CODE} supplier GRNs…`);
  const { data: grnsDeleted, error: grnErr } = await supabase
    .from("supplier_grns")
    .delete()
    .eq("sbu_id", bntyId)
    .select("id");
  if (grnErr) throw grnErr;
  console.log(`  Deleted ${(grnsDeleted ?? []).length} supplier GRN(s)`);

  console.log(`\n[5] Building product upserts…`);
  const nameToSku = new Map<string, string>();
  for (const p of existing) nameToSku.set(p.name.toLowerCase().trim(), p.sku);
  let nextSkuNum = existing.reduce((max, p) => Math.max(max, skuToNumber(p.sku)), 0) + 1;
  let reused = 0;
  let created = 0;

  const bySku = new Map<
    string,
    {
      name: string;
      sku: string;
      unit_of_measure: string;
      stock_quantity: number;
      low_stock_threshold: number;
      unit_cost: number | null;
      warehouse_location: string;
      is_active: boolean;
      updated_at: string;
    }
  >();
  const nameToNewSku = new Map<string, string>();

  for (const row of excelRows) {
    const key = row.name.toLowerCase().trim();
    let sku = nameToSku.get(key) ?? nameToNewSku.get(key);
    if (!sku) {
      sku = formatSku(nextSkuNum++);
      nameToNewSku.set(key, sku);
      created++;
    } else if (nameToSku.has(key) && !bySku.has(sku)) {
      reused++;
    }

    const prior = bySku.get(sku);
    if (prior) {
      prior.stock_quantity += row.stock_quantity;
    } else {
      bySku.set(sku, {
        name: row.name,
        sku,
        unit_of_measure: DEFAULT_UOM,
        stock_quantity: row.stock_quantity,
        low_stock_threshold: DEFAULT_LOW_STOCK,
        unit_cost: null,
        warehouse_location: WAREHOUSE_LOCATION,
        is_active: true,
        updated_at: new Date().toISOString(),
      });
    }
  }

  const upserts = [...bySku.values()];
  for (const p of upserts) {
    p.low_stock_threshold = Math.max(DEFAULT_LOW_STOCK, Math.round(p.stock_quantity * 0.1));
  }
  console.log(
    `  ${reused} matched by name (SKU preserved), ${created} new, ${excelRows.length - upserts.length} duplicate(s) merged`,
  );

  console.log(`\n[6] Upserting ${upserts.length} products…`);
  const BATCH = 100;
  let upsertedCount = 0;
  for (let i = 0; i < upserts.length; i += BATCH) {
    const { data, error } = await supabase
      .from("products")
      .upsert(upserts.slice(i, i + BATCH), { onConflict: "sku" })
      .select("id");
    if (error) throw error;
    upsertedCount += (data ?? []).length;
  }

  const totalQty = upserts.reduce((sum, p) => sum + p.stock_quantity, 0);
  console.log(`\n✓ Done. Leopard's Hill stock loaded.`);
  console.log(`  SBU id            : ${bntyId}`);
  console.log(`  Products upserted : ${upsertedCount}`);
  console.log(`    ↳ matched (name) : ${reused}`);
  console.log(`    ↳ new SKUs       : ${created}`);
  console.log(`  Total units       : ${totalQty.toLocaleString()}`);
  console.log(`  Warehouse bay     : ${WAREHOUSE_LOCATION}`);
}

main().catch((err) => {
  console.error("\n✗ Seed failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
