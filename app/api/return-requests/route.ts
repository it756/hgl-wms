import { NextResponse } from "next/server";
import { supabaseAdmin, getUserFromAuthHeader } from "../../../lib/supabaseServer";
import { createNotification } from "../../../lib/services/notificationService";
import { buildReturnNotificationMessage } from "../../../lib/notifications/messages";
import {
  discardRejectedParcelPhotos,
  readPhotoSubmission,
  uploadParcelPhotos,
  type ParcelPhotoRecord,
} from "../../../lib/services/parcelPhotoService";

interface AtomicReturnResult {
  id: string;
  reference_number: string;
}

function generateReturnReference(): string {
  const year = new Date().getFullYear();
  const seq = Math.floor(Math.random() * 90000 + 10000);
  return `RTN-${year}-${seq}`;
}

function statusForRpcError(message: string): number {
  if (message.includes("not found")) return 404;
  if (message.includes("forbidden") || message.includes("does not belong")) return 403;
  if (message.includes("completed transfers")) return 409;
  if (message.includes("required") || message.includes("at least one")) return 400;
  return 500;
}

/**
 * POST /api/return-requests
 * Unit Staff raises a return of previously received goods back to the warehouse.
 * Requires BU Manager sign-off before the Warehouse Manager can receive and restore stock.
 *
 * Body: multipart/form-data
 *   payload  JSON string: { original_transfer_request_id?, reason, notes?, items }
 *   photos   1-2 JPEG parcel photos taken with the in-app camera (required)
 */
export async function POST(req: Request) {
  const user = await getUserFromAuthHeader(req);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const role = (user.user_metadata as any)?.role ?? "";
  if (role !== "UNIT_STAFF") {
    return NextResponse.json({ error: "Forbidden: Unit Staff only" }, { status: 403 });
  }

  const sbu_id = (user.user_metadata as any)?.sbu_id ?? null;
  if (!sbu_id) {
    return NextResponse.json({ error: "User has no SBU assigned" }, { status: 400 });
  }

  const submission = await readPhotoSubmission(req);
  if (!submission.ok) return NextResponse.json({ error: submission.error }, { status: 400 });

  const { original_transfer_request_id, reason, notes, items } = submission.payload as any;

  if (!reason?.trim()) {
    return NextResponse.json({ error: "reason is required" }, { status: 400 });
  }
  if (!Array.isArray(items) || items.length === 0) {
    return NextResponse.json({ error: "At least one line item is required" }, { status: 400 });
  }
  for (const item of items) {
    if (!item.product_id || !item.quantity_to_return || item.quantity_to_return < 1) {
      return NextResponse.json(
        { error: "Each item must have a product_id and quantity_to_return >= 1" },
        { status: 400 },
      );
    }
  }

  const reference_number = generateReturnReference();

  let photos: ParcelPhotoRecord[];
  try {
    photos = await uploadParcelPhotos("return_request", submission.photos);
  } catch (err) {
    console.error(err);
    return NextResponse.json({ error: "Parcel photo upload failed" }, { status: 500 });
  }

  const {
    data,
    error: rpcError,
    status: rpcStatus,
  } = await supabaseAdmin.rpc("create_return_request_with_photos_atomic", {
    p_actor_id: user.id,
    p_reference_number: reference_number,
    p_original_transfer_request_id: original_transfer_request_id ?? null,
    p_reason: reason.trim(),
    p_notes: notes?.trim() ?? null,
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

  const created = data as AtomicReturnResult;
  const returnId = created.id;

  // Notify BU Manager for their SBU
  const message = await buildReturnNotificationMessage({
    returnId,
    headline: `Return request ${created.reference_number} requires your approval`,
    actorId: user.id,
    actorLabel: "Raised by",
  });
  await createNotification({
    user_role: "BU_MANAGER",
    type: "return_request_submitted",
    message,
    related_entity_id: returnId,
    dispatchChannels: true,
    actionUrl: `${process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000"}/returns/approvals`,
  });

  return NextResponse.json(
    { id: returnId, reference_number: created.reference_number },
    { status: 201 },
  );
}

/**
 * GET /api/return-requests
 * List return requests scoped by role.
 * UNIT_STAFF / BU_MANAGER → their SBU only
 * WAREHOUSE_MANAGER / FINANCE_MANAGER / ADMIN → all
 * Optional ?status= filter
 */
export async function GET(req: Request) {
  const user = await getUserFromAuthHeader(req);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const role = (user.user_metadata as any)?.role ?? "";
  const allowedRoles = [
    "UNIT_STAFF",
    "BU_MANAGER",
    "WAREHOUSE_MANAGER",
    "FINANCE_MANAGER",
    "ADMIN",
  ];
  if (!allowedRoles.includes(role)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const url = new URL(req.url);
  const statusFilter = url.searchParams.get("status");

  let query = supabaseAdmin
    .from("return_requests")
    .select(
      `id, reference_number, status, reason, notes, approval_notes, sbu_id,
       raised_by, approved_by, approved_at, received_by, received_at,
       created_at, updated_at,
       original_transfer_request_id,
       sbus ( id, name ),
       transfer_requests ( reference_number ),
       return_line_items (
         id, product_id, quantity_to_return, quantity_received,
         products ( name, sku, unit_of_measure, unit_cost )
       )`,
    )
    .order("created_at", { ascending: false });

  // Scope to the user's SBU for UNIT_STAFF and BU_MANAGER
  if (role === "UNIT_STAFF" || role === "BU_MANAGER") {
    const sbu_id = (user.user_metadata as any)?.sbu_id ?? null;
    if (!sbu_id) return NextResponse.json([], { status: 200 });
    query = query.eq("sbu_id", sbu_id);
  }

  if (statusFilter) {
    const statuses = statusFilter
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);

    if (statuses.length > 1) {
      query = query.in("status", statuses);
    } else if (statuses.length === 1) {
      query = query.eq("status", statuses[0]);
    }
  }

  const { data, error } = await query;
  if (error) {
    console.error(error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json(data ?? []);
}
