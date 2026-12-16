import { NextResponse } from "next/server";
import { supabaseAdmin, getUserFromAuthHeader } from "../../../../lib/supabaseServer";

/**
 * Lists transfer requests that still need a GRN from the caller's own unit.
 * A single transfer request may fan out to several destination units, so an
 * ISSUED/PARTIALLY_RECEIVED request only appears here if the caller's unit
 * has pending line items and hasn't already submitted its own GRN.
 */
export async function GET(req: Request) {
  try {
    const user = await getUserFromAuthHeader(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const role = (user.user_metadata as any)?.role || "";
    if (role !== "UNIT_STAFF") return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("unit_id")
      .eq("id", user.id)
      .single();
    if (profileError || !profile?.unit_id)
      return NextResponse.json(
        { error: "Your account has no unit assigned. Contact an administrator." },
        { status: 422 },
      );
    const unitId = profile.unit_id;

    // Transfer requests carrying at least one line item for this unit.
    const { data: candidates, error: candidatesError } = await supabaseAdmin
      .from("transfer_requests")
      .select(
        "*, sbus(id, name), transfer_line_items!inner(*, products(id, name, sku, stock_quantity, unit_of_measure, warehouse_location))",
      )
      .in("status", ["ISSUED", "PARTIALLY_RECEIVED", "COMPLETED", "COMPLETED_WITH_VARIANCE"])
      .eq("transfer_line_items.destination_unit_id", unitId)
      .order("created_at", { ascending: false });
    if (candidatesError) throw candidatesError;

    // A unit may submit again only when every earlier receipt was finally rejected.
    const candidateIds = (candidates ?? []).map((t: any) => t.id);
    let grnsByTransfer = new Map<string, string[]>();
    if (candidateIds.length > 0) {
      const { data: existingGrns, error: grnsError } = await supabaseAdmin
        .from("grns")
        .select("transfer_request_id, approval_status")
        .eq("unit_id", unitId)
        .in("transfer_request_id", candidateIds);
      if (grnsError) throw grnsError;
      grnsByTransfer = new Map();
      for (const grn of existingGrns ?? []) {
        const statuses = grnsByTransfer.get(grn.transfer_request_id) ?? [];
        statuses.push(grn.approval_status ?? "APPROVED");
        grnsByTransfer.set(grn.transfer_request_id, statuses);
      }
    }

    const pending = (candidates ?? [])
      .filter((t: any) => {
        const statuses = grnsByTransfer.get(t.id) ?? [];
        if (statuses.length > 0) return statuses.every((status) => status === "REJECTED");
        return ["ISSUED", "PARTIALLY_RECEIVED"].includes(t.status);
      })
      .map((t: any) => ({
        ...t,
        retry_after_rejection: (grnsByTransfer.get(t.id) ?? []).length > 0,
        // Only expose this unit's own line items — sibling destinations are not our concern.
        transfer_line_items: (t.transfer_line_items ?? []).filter(
          (l: any) => l.destination_unit_id === unitId,
        ),
      }));

    return NextResponse.json(pending);
  } catch (err: any) {
    console.error(err);
    return NextResponse.json({ error: err.message || "Internal" }, { status: 500 });
  }
}
