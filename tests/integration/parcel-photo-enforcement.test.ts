// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockFrom = vi.fn();
const mockRpc = vi.fn();
const mockGetUser = vi.fn();
const mockCreateNotification = vi.fn();
const mockBuildGrnNotificationMessage = vi.fn();
const mockBuildTransferNotificationMessage = vi.fn();
const mockUpload = vi.fn();
const mockRemove = vi.fn();
const mockStorageFrom = vi.fn(() => ({ upload: mockUpload, remove: mockRemove }));

interface TestChain {
  select: (...args: unknown[]) => TestChain;
  order: (...args: unknown[]) => TestChain;
  eq: (...args: unknown[]) => TestChain;
  in: (...args: unknown[]) => TestChain;
  single: (...args: unknown[]) => TestChain;
  maybeSingle: (...args: unknown[]) => TestChain;
  insert: (...args: unknown[]) => TestChain;
  update: (...args: unknown[]) => TestChain;
  not: (...args: unknown[]) => TestChain;
  then: (resolve: (value: { data: unknown; error: unknown }) => unknown) => Promise<unknown>;
}

vi.mock("../../lib/supabaseServer", () => ({
  supabaseAdmin: {
    from: mockFrom,
    rpc: mockRpc,
    storage: { from: mockStorageFrom },
    auth: { getUser: vi.fn(), admin: { getUserById: vi.fn() } },
  },
  getUserFromAuthHeader: mockGetUser,
}));
vi.mock("../../lib/services/notificationService", () => ({
  createNotification: mockCreateNotification,
}));
vi.mock("../../lib/notifications/messages", () => ({
  buildGrnNotificationMessage: mockBuildGrnNotificationMessage,
  buildTransferNotificationMessage: mockBuildTransferNotificationMessage,
}));

function makeChain(data: unknown, error: unknown = null) {
  const result = { data, error };
  const chain = {} as TestChain;
  const methods = [
    "select",
    "order",
    "eq",
    "in",
    "single",
    "maybeSingle",
    "insert",
    "update",
    "not",
  ] as const;
  for (const method of methods) {
    chain[method] = vi.fn(() => chain);
  }
  chain.then = (resolve: (value: typeof result) => void) => Promise.resolve(result).then(resolve);
  return chain;
}

const UNIT_STAFF = {
  id: "unit-user-001",
  user_metadata: { role: "UNIT_STAFF", sbu_id: "sbu-001" },
};

const GRN_PAYLOAD = {
  transfer_request_id: "tr-001",
  date_received: "2026-07-20",
  items: [{ product_id: "prod-001", issued_quantity: 5, quantity_received: 5 }],
};

function jpeg() {
  return new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], "parcel.jpg", {
    type: "image/jpeg",
  });
}

function submission(path: string, payload: unknown, photos: File[]) {
  const form = new FormData();
  form.append("payload", JSON.stringify(payload));
  photos.forEach((photo) => form.append("photos", photo));
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { Authorization: "Bearer token" },
    body: form,
  });
}

describe("parcel photo enforcement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetUser.mockResolvedValue(UNIT_STAFF);
    mockCreateNotification.mockResolvedValue({});
    mockBuildGrnNotificationMessage.mockResolvedValue("GRN notification");
    mockBuildTransferNotificationMessage.mockResolvedValue("Variance notification");
    mockFrom.mockImplementation((table: string) => {
      if (table === "transfer_requests") return makeChain({ sbu_id: "sbu-001" });
      if (table === "profiles") return makeChain([{ id: "manager-001" }]);
      return makeChain([]);
    });
    mockUpload.mockResolvedValue({ error: null });
    mockRemove.mockResolvedValue({ error: null });
  });

  it("keeps the incoming GRN history endpoint scoped to the signed-in staff member", async () => {
    const chain = {
      select: vi.fn(),
      order: vi.fn(),
      eq: vi.fn(),
      then: (resolve: (value: { data: unknown[]; error: null }) => void) =>
        Promise.resolve({ data: [], error: null }).then(resolve),
    };
    chain.select.mockReturnValue(chain);
    chain.order.mockReturnValue(chain);
    chain.eq.mockReturnValue(chain);
    mockFrom.mockReturnValue(chain);
    const { GET } = await import("../../app/api/grns/route");

    const res = await GET(new Request("http://localhost/api/grns?mine=true"));

    expect(res.status).toBe(200);
    expect(mockFrom).toHaveBeenCalledWith("grns");
    expect(chain.eq).toHaveBeenCalledWith("received_by", UNIT_STAFF.id);
  });

  it("rejects a GRN that has no parcel photos without touching storage or the database", async () => {
    const { POST } = await import("../../app/api/grns/route");

    const jsonOnly = await POST(
      new Request("http://localhost/api/grns", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer token" },
        body: JSON.stringify(GRN_PAYLOAD),
      }),
    );
    const noPhotos = await POST(submission("/api/grns", GRN_PAYLOAD, []));

    expect(jsonOnly.status).toBe(400);
    expect(noPhotos.status).toBe(400);
    expect((await noPhotos.json()).error).toMatch(/parcel photo is required/i);
    expect(mockStorageFrom).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("rejects too many photos and files that are not real JPEGs", async () => {
    const { POST } = await import("../../app/api/grns/route");
    const fakeJpeg = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "parcel.jpg", {
      type: "image/jpeg",
    });

    const tooMany = await POST(submission("/api/grns", GRN_PAYLOAD, [jpeg(), jpeg(), jpeg()]));
    const notJpeg = await POST(submission("/api/grns", GRN_PAYLOAD, [fakeJpeg]));

    expect(tooMany.status).toBe(400);
    expect(notJpeg.status).toBe(400);
    expect(mockStorageFrom).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("uploads the photos and submits the GRN together with their metadata", async () => {
    mockRpc.mockResolvedValue({
      data: {
        grn_id: "grn-001",
        status: "PENDING_APPROVAL",
        transfer_status: "COMPLETED",
        has_variance: false,
        proposal_id: null,
        retry_after_rejection: false,
      },
      error: null,
      status: 200,
    });

    const { POST } = await import("../../app/api/grns/route");
    const res = await POST(submission("/api/grns", GRN_PAYLOAD, [jpeg(), jpeg()]));

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      grnId: "grn-001",
      status: "PENDING_APPROVAL",
      transferStatus: "COMPLETED",
      retryAfterRejection: false,
    });
    expect(mockStorageFrom).toHaveBeenCalledWith("hgl-wms");
    expect(mockUpload).toHaveBeenCalledTimes(2);
    expect(mockRemove).not.toHaveBeenCalled();
    expect(mockRpc).toHaveBeenCalledWith("submit_grn_with_photos_atomic", {
      p_actor_id: "unit-user-001",
      p_transfer_request_id: "tr-001",
      p_date_received: "2026-07-20",
      p_condition_notes: null,
      p_items: GRN_PAYLOAD.items,
      p_photos: [1, 2].map((n) => ({
        storage_path: expect.stringMatching(/^grn\/parcel-photos\/.+\.jpg$/),
        file_name: `parcel-photo-${n}.jpg`,
        file_size: 4,
        mime_type: "image/jpeg",
      })),
    });
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: "manager-001",
        type: "grn_pending_bu_approval",
        related_entity_id: "grn-001",
      }),
    );
  });

  it("returns a partial receipt status while other destination units are outstanding", async () => {
    mockRpc.mockResolvedValue({
      data: {
        grn_id: "grn-001",
        status: "PENDING_APPROVAL",
        transfer_status: "PARTIALLY_RECEIVED",
        has_variance: false,
        proposal_id: null,
        retry_after_rejection: false,
      },
      error: null,
      status: 200,
    });

    const { POST } = await import("../../app/api/grns/route");
    const res = await POST(submission("/api/grns", GRN_PAYLOAD, [jpeg()]));

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      grnId: "grn-001",
      status: "PENDING_APPROVAL",
      transferStatus: "PARTIALLY_RECEIVED",
      retryAfterRejection: false,
    });
    expect(mockRpc).toHaveBeenCalledWith(
      "submit_grn_with_photos_atomic",
      expect.objectContaining({ p_actor_id: UNIT_STAFF.id, p_photos: expect.any(Array) }),
    );
  });

  it("returns a pending approval state for a corrected submission after rejection", async () => {
    mockRpc.mockResolvedValue({
      data: {
        grn_id: "grn-corrected",
        status: "PENDING_APPROVAL",
        transfer_status: "COMPLETED_WITH_VARIANCE",
        has_variance: false,
        proposal_id: null,
        retry_after_rejection: true,
      },
      error: null,
      status: 200,
    });

    const { POST } = await import("../../app/api/grns/route");
    const response = await POST(submission("/api/grns", GRN_PAYLOAD, [jpeg()]));

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      grnId: "grn-corrected",
      status: "PENDING_APPROVAL",
      retryAfterRejection: true,
    });
    expect(mockRpc).toHaveBeenCalledWith(
      "submit_grn_with_photos_atomic",
      expect.objectContaining({ p_transfer_request_id: GRN_PAYLOAD.transfer_request_id }),
    );
  });

  it("reports an already-received unit as a conflict and removes its uploaded photo", async () => {
    mockRpc.mockResolvedValue({
      data: null,
      error: { message: "your unit has already submitted a GRN", code: "P0001" },
      status: 400,
    });

    const { POST } = await import("../../app/api/grns/route");
    const res = await POST(submission("/api/grns", GRN_PAYLOAD, [jpeg()]));

    expect(res.status).toBe(409);
    expect(mockRemove).toHaveBeenCalledTimes(1);
  });

  it("reports mismatched unit line items as a bad request and removes the uploaded photo", async () => {
    mockRpc.mockResolvedValue({
      data: null,
      error: {
        message: "submitted line items do not match this unit's transfer lines",
        code: "P0001",
      },
      status: 400,
    });

    const { POST } = await import("../../app/api/grns/route");
    const res = await POST(submission("/api/grns", GRN_PAYLOAD, [jpeg()]));

    expect(res.status).toBe(400);
    expect(mockRemove).toHaveBeenCalledTimes(1);
  });

  it("removes the uploaded photos when the database rejects the GRN", async () => {
    mockRpc.mockResolvedValue({
      data: null,
      error: {
        message: "submit_grn_atomic: transfer must be ISSUED (current: COMPLETED)",
        code: "P0001",
      },
      status: 400,
    });

    const { POST } = await import("../../app/api/grns/route");
    const res = await POST(submission("/api/grns", GRN_PAYLOAD, [jpeg()]));

    expect(res.status).toBe(409);
    expect(mockRemove).toHaveBeenCalledWith([
      expect.stringMatching(/^grn\/parcel-photos\/.+\.jpg$/),
    ]);
  });

  it("keeps the uploaded photos when the outcome of the submission is unknown", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockRpc.mockResolvedValue({
      data: null,
      error: { message: "TypeError: fetch failed", code: "" },
      status: 0,
    });

    try {
      const { POST } = await import("../../app/api/grns/route");
      const res = await POST(submission("/api/grns", GRN_PAYLOAD, [jpeg()]));

      expect(res.status).toBe(500);
      expect(mockRemove).not.toHaveBeenCalled();
      expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith(
        "Submission outcome unknown; keeping uploaded parcel photos:",
        [mockUpload.mock.calls[0][0]],
      );
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("rejects a return request that has no parcel photos", async () => {
    const { POST } = await import("../../app/api/return-requests/route");
    const res = await POST(
      submission(
        "/api/return-requests",
        { reason: "Damaged", items: [{ product_id: "prod-001", quantity_to_return: 1 }] },
        [],
      ),
    );

    expect(res.status).toBe(400);
    expect(mockStorageFrom).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("refuses to delete a parcel photo, even for its uploader", async () => {
    const single = vi.fn(() =>
      Promise.resolve({
        data: {
          id: "doc-001",
          storage_path: "return_request/parcel-photos/a.jpg",
          uploaded_by: "unit-user-001",
          transaction_type: "return_request",
          transaction_id: "rr-001",
          document_label: "Parcel photo",
        },
        error: null,
      }),
    );
    const chain: any = { select: vi.fn(() => chain), eq: vi.fn(() => chain), single };
    mockFrom.mockReturnValue(chain);

    const { DELETE } = await import("../../app/api/documents/[id]/route");
    const res = await DELETE(
      new Request("http://localhost/api/documents/doc-001", {
        method: "DELETE",
        headers: { Authorization: "Bearer token" },
      }),
      { params: Promise.resolve({ id: "doc-001" }) },
    );

    expect(res.status).toBe(403);
    expect(mockStorageFrom).not.toHaveBeenCalled();
  });
});
