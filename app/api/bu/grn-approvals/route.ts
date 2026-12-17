import { NextResponse } from "next/server";
import { supabaseAdmin, getUserFromAuthHeader } from "../../../../lib/supabaseServer";
import { writeAuditLog } from "../../../../lib/services/auditService";
import { createNotification } from "../../../../lib/services/notificationService";
import { buildGrnNotificationMessage } from "../../../../lib/notifications/messages";

interface GrnApprovalTarget {
  id: string;
  received_by: string;
  approval_status: string;
  transfer_request_id: string;
  transfer_requests: {
    sbu_id: string;
    reference_number: string;
  };
}

function rpcErrorResponse(message: string) {
  if (message.includes("not found")) return NextResponse.json({ error: message }, { status: 404 });
  if (message.includes("forbidden"))
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if (message.includes("no longer pending")) {
    return NextResponse.json({ error: message }, { status: 409 });
  }
  return NextResponse.json({ error: "GRN approval failed" }, { status: 500 });
}

async function getManagerSbu(userId: string) {
  const { data: profile, error } = await supabaseAdmin
    .from("profiles")
    .select("sbu_id")
    .eq("id", userId)
    .single();
  if (error || !profile?.sbu_id) return null;
  return profile.sbu_id as string;
}

export async function GET(req: Request) {
  try {
    const user = await getUserFromAuthHeader(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (user.user_metadata?.role !== "BU_MANAGER") {
      return NextResponse.json({ error: "Forbidden: BU Manager only" }, { status: 403 });
    }

    const sbuId = await getManagerSbu(user.id);
    if (!sbuId) {
      return NextResponse.json({ error: "Your account has no SBU assigned." }, { status: 422 });
    }

    const { data, error } = await supabaseAdmin
      .from("grns")
      .select(
        `id, transfer_request_id, received_by, date_received, condition_notes, has_variance,
         approval_status, created_at,
         transfer_requests!inner(id, reference_number, sbu_id, sbus(id, name, code), sbu_units(id, name, code)),
         grn_line_items(
           id, product_id, issued_quantity, quantity_received, variance_notes,
           products(id, name, sku, unit_of_measure)
         )`,
      )
      .eq("approval_status", "PENDING_APPROVAL")
      .eq("transfer_requests.sbu_id", sbuId)
      .order("created_at", { ascending: true });

    if (error) throw error;
    return NextResponse.json(data ?? []);
  } catch (error: unknown) {
    console.error("GET /api/bu/grn-approvals error:", error);
    return NextResponse.json({ error: "Failed to load GRN approvals" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const user = await getUserFromAuthHeader(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (user.user_metadata?.role !== "BU_MANAGER") {
      return NextResponse.json({ error: "Forbidden: BU Manager only" }, { status: 403 });
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Request body must be an object" }, { status: 400 });
    }
    const requestBody = body as { grn_id?: unknown; action?: unknown; notes?: unknown };
    const grnId = requestBody.grn_id;
    const action = requestBody.action;
    const notes = requestBody.notes;
    if (typeof grnId !== "string" || !grnId) {
      return NextResponse.json({ error: "grn_id is required" }, { status: 400 });
    }
    if (action !== "approve" && action !== "reject") {
      return NextResponse.json({ error: "action must be approve or reject" }, { status: 400 });
    }
    if (notes !== undefined && (typeof notes !== "string" || notes.length > 2000)) {
      return NextResponse.json(
        { error: "notes must be a string of at most 2000 characters" },
        { status: 400 },
      );
    }

    const sbuId = await getManagerSbu(user.id);
    if (!sbuId) {
      return NextResponse.json({ error: "Your account has no SBU assigned." }, { status: 422 });
    }

    const { data: target, error: targetError } = await supabaseAdmin
      .from("grns")
      .select(
        "id, received_by, approval_status, transfer_request_id, transfer_requests!inner(sbu_id, reference_number)",
      )
      .eq("id", grnId)
      .maybeSingle();

    if (targetError) throw targetError;
    if (!target) return NextResponse.json({ error: "GRN not found" }, { status: 404 });

    const grn = target as unknown as GrnApprovalTarget;
    if (grn.transfer_requests.sbu_id !== sbuId) {
      return NextResponse.json({ error: "This GRN does not belong to your SBU" }, { status: 403 });
    }
    if (grn.approval_status !== "PENDING_APPROVAL") {
      return NextResponse.json({ error: `GRN is already ${grn.approval_status}` }, { status: 409 });
    }

    const { data, error } = await supabaseAdmin.rpc("decide_grn_approval_atomic", {
      p_actor_id: user.id,
      p_grn_id: grnId,
      p_action: action,
      p_notes: typeof notes === "string" ? notes : null,
    });
    if (error) return rpcErrorResponse(error.message);

    const status = action === "approve" ? "APPROVED" : "REJECTED";
    await writeAuditLog({
      entity_type: "grn",
      entity_id: grnId,
      action: action === "approve" ? "bu_approved" : "bu_rejected",
      performed_by: user.id,
      previous_value: { approval_status: "PENDING_APPROVAL" },
      new_value: { approval_status: status, approval_notes: notes ?? null },
    });

    try {
      const message = await buildGrnNotificationMessage({
        grnId,
        headline:
          action === "approve"
            ? `GRN ${grn.transfer_requests.reference_number} was approved by your BU Manager`
            : `GRN ${grn.transfer_requests.reference_number} was rejected by your BU Manager`,
        actorId: user.id,
        actorLabel: "BU Manager decision",
        notes: typeof notes === "string" ? notes : undefined,
      });
      await createNotification({
        user_id: grn.received_by,
        related_entity_id: grnId,
        type: action === "approve" ? "grn_approved_by_bu" : "grn_rejected_by_bu",
        message,
        dispatchChannels: true,
        actionUrl: `${process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000"}/grn/submit`,
      });
    } catch (notificationError) {
      console.error("Failed to notify GRN submitter:", notificationError);
    }

    return NextResponse.json({ ...(data as object), status });
  } catch (error: unknown) {
    console.error("POST /api/bu/grn-approvals error:", error);
    return NextResponse.json({ error: "GRN approval failed" }, { status: 500 });
  }
}
