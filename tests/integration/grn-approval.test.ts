// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const mockFrom = vi.fn();
const mockRpc = vi.fn();
const mockGetUser = vi.fn();
const mockWriteAuditLog = vi.fn();
const mockCreateNotification = vi.fn();
const mockBuildGrnNotificationMessage = vi.fn();

interface QueryChain {
  calls: Record<string, unknown[][]>;
  select: (...args: unknown[]) => QueryChain;
  order: (...args: unknown[]) => QueryChain;
  eq: (...args: unknown[]) => QueryChain;
  in: (...args: unknown[]) => QueryChain;
  single: (...args: unknown[]) => QueryChain;
  maybeSingle: (...args: unknown[]) => QueryChain;
  insert: (...args: unknown[]) => QueryChain;
  update: (...args: unknown[]) => QueryChain;
  not: (...args: unknown[]) => QueryChain;
  then: (resolve: (value: { data: unknown; error: unknown }) => unknown) => Promise<unknown>;
}

vi.mock("../../lib/supabaseServer", () => ({
  supabaseAdmin: { from: mockFrom, rpc: mockRpc },
  getUserFromAuthHeader: mockGetUser,
}));
vi.mock("../../lib/services/auditService", () => ({
  writeAuditLog: mockWriteAuditLog,
}));
vi.mock("../../lib/services/notificationService", () => ({
  createNotification: mockCreateNotification,
}));
vi.mock("../../lib/notifications/messages", () => ({
  buildGrnNotificationMessage: mockBuildGrnNotificationMessage,
}));

function makeChain(data: unknown, error: unknown = null) {
  const result = { data, error };
  const calls: Record<string, unknown[][]> = {};
  const chain = {} as QueryChain;
  chain.calls = calls;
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
    calls[method] = [];
    chain[method] = vi.fn((...args: unknown[]) => {
      calls[method].push(args);
      return chain;
    });
  }
  chain.then = (resolve: (value: typeof result) => void) => Promise.resolve(result).then(resolve);
  return chain;
}

const BU_MANAGER = {
  id: "manager-001",
  user_metadata: { role: "BU_MANAGER" },
};

const GRN = {
  id: "grn-001",
  transfer_request_id: "transfer-001",
  received_by: "staff-001",
  approval_status: "PENDING_APPROVAL",
  transfer_requests: { sbu_id: "sbu-001", reference_number: "TR-001" },
};

describe("BU Manager GRN approval", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetUser.mockResolvedValue(BU_MANAGER);
    mockWriteAuditLog.mockResolvedValue(undefined);
    mockCreateNotification.mockResolvedValue({});
    mockBuildGrnNotificationMessage.mockResolvedValue("GRN decision");
    mockRpc.mockResolvedValue({
      data: { grn_id: GRN.id, status: "APPROVED", approved_by: BU_MANAGER.id },
      error: null,
    });
    mockFrom.mockImplementation((table: string) => {
      if (table === "profiles") return makeChain({ sbu_id: "sbu-001" });
      if (table === "grns") return makeChain([GRN]);
      return makeChain([]);
    });
  });

  it("lists only pending GRNs in the authenticated manager's profile SBU", async () => {
    let queueQuery: ReturnType<typeof makeChain>;
    const queue = [
      {
        ...GRN,
        grn_line_items: [
          {
            id: "line-001",
            issued_quantity: 10,
            quantity_received: 8,
            variance_notes: "Two cartons damaged",
          },
        ],
      },
    ];
    mockFrom.mockImplementation((table: string) => {
      if (table === "profiles") return makeChain({ sbu_id: "sbu-001" });
      if (table === "grns") {
        queueQuery = makeChain(queue);
        return queueQuery;
      }
      return makeChain([]);
    });

    const { GET } = await import("../../app/api/bu/grn-approvals/route");
    const response = await GET(new Request("http://localhost/api/bu/grn-approvals"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body[0].grn_line_items[0].variance_notes).toBe("Two cartons damaged");
    expect(queueQuery!.calls.eq).toContainEqual(["approval_status", "PENDING_APPROVAL"]);
    expect(queueQuery!.calls.eq).toContainEqual(["transfer_requests.sbu_id", "sbu-001"]);
  });

  it("rejects a decision for a GRN outside the manager's SBU without calling the decision RPC", async () => {
    mockFrom.mockImplementation((table: string) => {
      if (table === "profiles") return makeChain({ sbu_id: "sbu-002" });
      if (table === "grns") {
        return makeChain({
          ...GRN,
          transfer_requests: { ...GRN.transfer_requests, sbu_id: "sbu-001" },
        });
      }
      return makeChain([]);
    });

    const { POST } = await import("../../app/api/bu/grn-approvals/route");
    const response = await POST(
      new Request("http://localhost/api/bu/grn-approvals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ grn_id: GRN.id, action: "approve" }),
      }),
    );

    expect(response.status).toBe(403);
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("returns a conflict for a stale decision without changing the GRN", async () => {
    mockFrom.mockImplementation((table: string) => {
      if (table === "profiles") return makeChain({ sbu_id: "sbu-001" });
      if (table === "grns") return makeChain({ ...GRN, approval_status: "REJECTED" });
      return makeChain([]);
    });

    const { POST } = await import("../../app/api/bu/grn-approvals/route");
    const response = await POST(
      new Request("http://localhost/api/bu/grn-approvals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ grn_id: GRN.id, action: "approve" }),
      }),
    );

    expect(response.status).toBe(409);
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it.each([
    ["approve", "APPROVED", "grn_approved_by_bu"],
    ["reject", "REJECTED", "grn_rejected_by_bu"],
  ] as const)(
    "records %s atomically, audits it, and notifies the submitter",
    async (action, status, notificationType) => {
      mockFrom.mockImplementation((table: string) => {
        if (table === "profiles") return makeChain({ sbu_id: "sbu-001" });
        if (table === "grns") return makeChain(GRN);
        return makeChain([]);
      });
      mockRpc.mockResolvedValue({
        data: { grn_id: GRN.id, status, approved_by: BU_MANAGER.id },
        error: null,
      });
      const { POST } = await import("../../app/api/bu/grn-approvals/route");
      const response = await POST(
        new Request("http://localhost/api/bu/grn-approvals", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ grn_id: GRN.id, action, notes: "Reviewed parcel photos" }),
        }),
      );

      expect(response.status).toBe(200);
      expect(mockRpc).toHaveBeenCalledWith("decide_grn_approval_atomic", {
        p_actor_id: BU_MANAGER.id,
        p_grn_id: GRN.id,
        p_action: action,
        p_notes: "Reviewed parcel photos",
      });
      expect(mockWriteAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          entity_type: "grn",
          entity_id: GRN.id,
          action: action === "approve" ? "bu_approved" : "bu_rejected",
        }),
      );
      expect(mockCreateNotification).toHaveBeenCalledWith(
        expect.objectContaining({ user_id: "staff-001", type: notificationType }),
      );
      expect((await response.json()).status).toBe(status);
    },
  );

  it("offers a new submission only when all earlier GRNs were rejected", async () => {
    const candidates = [
      { id: "transfer-new", status: "ISSUED", transfer_line_items: [] },
      { id: "transfer-rejected", status: "COMPLETED", transfer_line_items: [] },
      { id: "transfer-pending", status: "COMPLETED", transfer_line_items: [] },
      { id: "transfer-approved", status: "COMPLETED", transfer_line_items: [] },
    ];
    mockGetUser.mockResolvedValue({
      id: "staff-001",
      user_metadata: { role: "UNIT_STAFF" },
    });
    mockFrom.mockImplementation((table: string) => {
      if (table === "profiles") return makeChain({ unit_id: "unit-001" });
      if (table === "transfer_requests") return makeChain(candidates);
      if (table === "grns") {
        return makeChain([
          { transfer_request_id: "transfer-rejected", approval_status: "REJECTED" },
          { transfer_request_id: "transfer-pending", approval_status: "PENDING_APPROVAL" },
          { transfer_request_id: "transfer-approved", approval_status: "APPROVED" },
        ]);
      }
      return makeChain([]);
    });

    const { GET } = await import("../../app/api/grns/available/route");
    const response = await GET(new Request("http://localhost/api/grns/available"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.map((transfer: { id: string }) => transfer.id)).toEqual([
      "transfer-new",
      "transfer-rejected",
    ]);
    expect(body[1].retry_after_rejection).toBe(true);
  });

  it("uses actual issued quantities when preparing the GRN for variance review", async () => {
    mockGetUser.mockResolvedValue({
      id: "staff-001",
      user_metadata: { role: "UNIT_STAFF" },
    });
    const candidate = {
      id: "transfer-short-issue",
      status: "ISSUED",
      transfer_line_items: [
        {
          product_id: "product-001",
          destination_unit_id: "unit-001",
          requested_quantity: 12,
        },
      ],
      issuances: [
        {
          issuance_line_items: [
            {
              product_id: "product-001",
              destination_unit_id: "unit-001",
              quantity_issued: 8,
            },
          ],
        },
      ],
    };
    mockFrom.mockImplementation((table: string) => {
      if (table === "profiles") return makeChain({ unit_id: "unit-001" });
      if (table === "transfer_requests") return makeChain([candidate]);
      if (table === "grns") return makeChain([]);
      return makeChain([]);
    });

    const { GET } = await import("../../app/api/grns/available/route");
    const response = await GET(new Request("http://localhost/api/grns/available"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body[0].transfer_line_items[0]).toMatchObject({
      requested_quantity: 12,
      issued_quantity: 8,
    });
  });

  it("backfills existing GRNs as approved and gates only station-level stock", () => {
    const migration = readFileSync(
      resolve(process.cwd(), "supabase/migrations/051_sbu_grn_approval.sql"),
      "utf8",
    );

    expect(migration).toContain("SET approval_status = 'APPROVED'");
    expect(migration).toContain("AND gr.approval_status = 'APPROVED'");
    expect(migration).toContain("SUM(gli.quantity_received)::integer");
    expect(migration).not.toContain("CREATE OR REPLACE VIEW public.sbu_stock");
    expect(migration).toContain("DROP INDEX IF EXISTS public.idx_grns_transfer_unit_unique");
    expect(migration).toContain("FOR UPDATE");
    expect(migration).toContain("v_retry_after_rejection");
    expect(migration).toContain("SELECT ili.product_id, ili.quantity_issued");
  });
});
