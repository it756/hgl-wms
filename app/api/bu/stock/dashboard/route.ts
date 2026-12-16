import { NextResponse } from "next/server";
import { getUserFromAuthHeader, supabaseAdmin } from "@/lib/supabaseServer";
import {
  readInventoryCursor,
  validInventoryId,
  writeInventoryCursor,
} from "@/lib/api/inventoryCursor";
import { INVENTORY_PAGE_SIZE, type InventorySummary } from "@/lib/inventoryDashboard";

interface StockRow {
  product_id: string;
  product_name: string;
}

export async function GET(req: Request) {
  const user = await getUserFromAuthHeader(req);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const role = user.user_metadata.role;
  const privileged = ["ADMIN", "WAREHOUSE_MANAGER", "FINANCE_MANAGER"].includes(role);
  if (!privileged && role !== "BU_MANAGER" && role !== "UNIT_STAFF") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const params = new URL(req.url).searchParams;
  const search = (params.get("search") ?? "").trim();
  const unitId =
    role === "UNIT_STAFF" ? user.user_metadata.unit_id : privileged ? params.get("unit_id") : null;
  const sbuId =
    role === "BU_MANAGER"
      ? user.user_metadata.sbu_id
      : privileged
        ? params.get("sbu_id") || user.user_metadata.sbu_id
        : null;
  if (
    search.length > 100 ||
    (unitId && !validInventoryId(unitId)) ||
    (sbuId && !validInventoryId(sbuId))
  ) {
    return NextResponse.json({ error: "Invalid search or stock scope." }, { status: 400 });
  }
  if (!unitId && !sbuId) {
    return NextResponse.json({ error: "No stock scope assigned." }, { status: 422 });
  }
  const scope = unitId ? `unit:${unitId}` : `sbu:${sbuId}`;
  let cursor;
  try {
    cursor = readInventoryCursor(params.get("cursor"), scope, search);
  } catch {
    return NextResponse.json({ error: "Invalid cursor. Restart your search." }, { status: 400 });
  }
  const { data, error } = await supabaseAdmin.rpc("inventory_stock_dashboard", {
    p_sbu_id: sbuId || null,
    p_unit_id: unitId || null,
    p_search: search,
    p_after_name: cursor?.name ?? null,
    p_after_id: cursor?.id ?? null,
    p_limit: INVENTORY_PAGE_SIZE,
  });
  if (error || !data) {
    console.error("inventory stock dashboard query failed:", error);
    return NextResponse.json({ error: "Could not load stock. Please retry." }, { status: 500 });
  }
  const result = data as { items: StockRow[]; summary: InventorySummary };
  const items = result.items.slice(0, INVENTORY_PAGE_SIZE);
  const last = items.at(-1);
  const nextCursor =
    result.items.length > INVENTORY_PAGE_SIZE && last
      ? writeInventoryCursor({ scope, search, name: last.product_name, id: last.product_id })
      : null;
  return NextResponse.json(
    { items, summary: result.summary, nextCursor },
    {
      headers: { "Cache-Control": "private, no-store" },
    },
  );
}
