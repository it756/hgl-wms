import { NextResponse } from "next/server";
import { getUserFromAuthHeader, supabaseAdmin } from "@/lib/supabaseServer";
import {
  readInventoryCursor,
  validInventoryId,
  writeInventoryCursor,
} from "@/lib/api/inventoryCursor";
import { INVENTORY_PAGE_SIZE, type CatalogueSummary } from "@/lib/inventoryDashboard";

interface ProductRow {
  id: string;
  name: string;
}

export async function GET(req: Request) {
  const user = await getUserFromAuthHeader(req);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!["ADMIN", "WAREHOUSE_MANAGER", "FINANCE_MANAGER"].includes(user.user_metadata.role)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const params = new URL(req.url).searchParams;
  const search = params.get("search") ?? "";
  const sbuId = params.get("sbu_id") ?? "";
  if (search.length > 100 || (sbuId && !validInventoryId(sbuId))) {
    return NextResponse.json({ error: "Invalid search or SBU." }, { status: 400 });
  }
  const scope = `catalogue:${sbuId}`;
  let cursor;
  try {
    cursor = readInventoryCursor(params.get("cursor"), scope, search);
  } catch {
    return NextResponse.json({ error: "Invalid cursor. Restart your search." }, { status: 400 });
  }

  const { data, error } = await supabaseAdmin.rpc("inventory_catalogue_dashboard", {
    p_sbu_id: sbuId || null,
    p_search: search,
    p_after_name: cursor?.name ?? null,
    p_after_id: cursor?.id ?? null,
    p_limit: INVENTORY_PAGE_SIZE,
  });
  if (error || !data) {
    console.error("inventory catalogue dashboard query failed:", error);
    return NextResponse.json({ error: "Could not load catalogue. Please retry." }, { status: 500 });
  }
  const result = data as { items: ProductRow[]; summary: CatalogueSummary };
  const items = result.items.slice(0, INVENTORY_PAGE_SIZE);
  const last = items.at(-1);
  const nextCursor =
    result.items.length > INVENTORY_PAGE_SIZE && last
      ? writeInventoryCursor({ scope, search, name: last.name, id: last.id })
      : null;
  return NextResponse.json(
    { items, summary: result.summary, nextCursor },
    {
      headers: { "Cache-Control": "private, no-store" },
    },
  );
}
