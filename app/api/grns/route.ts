import { NextResponse } from "next/server";
import { supabaseAdmin, getUserFromAuthHeader } from "../../../lib/supabaseServer";
import { createNotification } from "../../../lib/services/notificationService";
import {
  buildGrnNotificationMessage,
  buildTransferNotificationMessage,
} from "../../../lib/notifications/messages";
import {
  discardRejectedParcelPhotos,
  readPhotoSubmission,
  uploadParcelPhotos,
} from "../../../lib/services/parcelPhotoService";

interface AtomicGrnResult {
  grn_id: string;
  status: string;
  transfer_status: string;
  has_variance: boolean;
  proposal_id: string | null;
  retry_after_rejection: boolean;
}

function statusForRpcError(message: string): number {
  if (message.includes("not found")) return 404;
  if (message.includes("forbidden") || message.includes("does not match")) return 403;
  if (message.includes("already submitted") || message.includes("must be ISSUED")) return 409;
  if (message.includes("no unit assigned")) return 422;
  if (
    message.includes("required") ||
    message.includes("at least one") ||
    message.includes("line items do not match")
  )
    return 400;
  return 500;
}

export async function GET(req: Request) {
  try {
    const user = await getUserFromAuthHeader(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const role = user.user_metadata?.role || "";
    if (!["UNIT_STAFF", "BU_MANAGER", "WAREHOUSE_MANAGER", "ADMIN"].includes(role)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const sbuId = user.user_metadata?.sbu_id || null;
    const mineOnly = new URL(req.url).searchParams.get("mine") === "true";
    let query = supabaseAdmin
      .from("grns")
      .select(
        `id, transfer_request_id, received_by, date_received, condition_notes, has_variance,
         approval_status, approval_notes, approved_by, approved_at, created_at,
         transfer_requests!inner ( id, reference_number, sbu_id, status, sbus ( id, name, code ) ),
         grn_line_items (
           id, product_id, issued_quantity, quantity_received, variance_notes,
           products ( id, name, sku, unit_of_measure )
         )`,
      )
      .order("created_at", { ascending: false });

    if (role === "UNIT_STAFF" || mineOnly) {
      query = query.eq("received_by", user.id);
    } else if (role === "BU_MANAGER") {
      if (!sbuId) return NextResponse.json([], { status: 200 });
      query = query.eq("transfer_requests.sbu_id", sbuId);
    }

    const { data, error } = await query;
    if (error) throw error;
    return NextResponse.json(data ?? []);
  } catch (err: unknown) {
    console.error(err);
    return NextResponse.json({ error: "Failed to load GRNs" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const user = await getUserFromAuthHeader(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (user.user_metadata?.role !== "UNIT_STAFF") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const submission = await readPhotoSubmission(req);
    if (!submission.ok) return NextResponse.json({ error: submission.error }, { status: 400 });
    const { transfer_request_id, date_received, items, condition_notes } = submission.payload;
    if (typeof transfer_request_id !== "string" || !transfer_request_id) {
      return NextResponse.json({ error: "transfer_request_id is required" }, { status: 400 });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ error: "No items" }, { status: 400 });
    }

    const photos = await uploadParcelPhotos("grn", submission.photos);
    const {
      data,
      error: rpcError,
      status: rpcStatus,
    } = await supabaseAdmin.rpc("submit_grn_with_photos_atomic", {
      p_actor_id: user.id,
      p_transfer_request_id: transfer_request_id,
      p_date_received: date_received ?? null,
      p_condition_notes: condition_notes ?? null,
      p_items: items,
      p_photos: photos,
    });
    if (rpcError) {
      await discardRejectedParcelPhotos(photos, rpcError, rpcStatus);
      return NextResponse.json(
        { error: rpcError.message },
        { status: statusForRpcError(rpcError.message) },
      );
    }

    const result = data as AtomicGrnResult;
    try {
      const { data: transfer, error: transferError } = await supabaseAdmin
        .from("transfer_requests")
        .select("sbu_id")
        .eq("id", transfer_request_id)
        .single();
      if (transferError) throw transferError;
      const { data: managers, error: managersError } = await supabaseAdmin
        .from("profiles")
        .select("id")
        .eq("role", "BU_MANAGER")
        .eq("is_active", true)
        .eq("sbu_id", transfer.sbu_id);
      if (managersError) throw managersError;

      if (!managers?.length) {
        console.error("No active BU_MANAGER found for GRN SBU", transfer.sbu_id);
      }
      const message = await buildGrnNotificationMessage({
        grnId: result.grn_id,
        headline: "A new goods receipt is awaiting BU Manager approval",
        actorId: user.id,
        actorLabel: "Submitted by",
        notes: typeof condition_notes === "string" ? condition_notes : undefined,
      });
      await Promise.all(
        (managers ?? []).map((manager) =>
          createNotification({
            user_id: manager.id,
            related_entity_id: result.grn_id,
            type: "grn_pending_bu_approval",
            message,
            dispatchChannels: true,
            actionUrl: `${process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000"}/bu/grn-approvals`,
          }),
        ),
      );
    } catch (notificationError) {
      // The GRN is already committed; avoid prompting a duplicate submission on notification failure.
      console.error("Failed to notify BU Manager about GRN:", notificationError);
    }

    if (result.has_variance) {
      try {
        const notes = typeof condition_notes === "string" ? condition_notes : undefined;
        const message = await buildGrnNotificationMessage({
          grnId: result.grn_id,
          headline: "A goods receipt reported a variance against the issued quantity",
          actorId: user.id,
          actorLabel: "Received by",
          notes,
        });
        await createNotification({
          related_entity_id: transfer_request_id,
          type: "grn_variance",
          message,
          user_role: "WAREHOUSE_MANAGER",
          dispatchChannels: true,
          actionUrl: `${process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000"}/warehouse/queue`,
        });
        if (result.proposal_id) {
          const proposalMessage = await buildTransferNotificationMessage({
            transferId: transfer_request_id,
            headline: "Variance proposal auto-raised from receipt — pending Finance review",
            actorId: user.id,
            actorLabel: "Received by",
            notes,
          });
          await createNotification({
            related_entity_id: result.proposal_id,
            type: "variance_proposal_submitted",
            message: proposalMessage,
            user_role: "FINANCE_MANAGER",
            dispatchChannels: true,
            actionUrl: `${process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000"}/finance/queue`,
          });
        }
      } catch (notificationError) {
        console.error("Failed to notify about GRN variance:", notificationError);
      }
    }
    return NextResponse.json(
      {
        grnId: result.grn_id,
        status: result.status,
        transferStatus: result.transfer_status,
        retryAfterRejection: result.retry_after_rejection,
      },
      { status: 201 },
    );
  } catch (err: unknown) {
    console.error(err);
    return NextResponse.json({ error: "GRN submission failed" }, { status: 500 });
  }
}
