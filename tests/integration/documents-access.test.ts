// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockFrom = vi.fn();
const mockRpc = vi.fn();
const mockGetUser = vi.fn();
const mockUpload = vi.fn();
const mockRemove = vi.fn();
const mockCreateSignedUrl = vi.fn();
const mockStorageFrom = vi.fn(() => ({
  upload: mockUpload,
  remove: mockRemove,
  createSignedUrl: mockCreateSignedUrl,
}));

vi.mock("../../lib/supabaseServer", () => ({
  supabaseAdmin: {
    from: mockFrom,
    rpc: mockRpc,
    storage: { from: mockStorageFrom },
    auth: { getUser: vi.fn(), admin: { getUserById: vi.fn() } },
  },
  getUserFromAuthHeader: mockGetUser,
}));

function makeChain(result: unknown) {
  const chain: any = {};
  const self = () => chain;
  chain.select = vi.fn(self);
  chain.delete = vi.fn(self);
  chain.eq = vi.fn(self);
  chain.order = vi.fn(self);
  chain.single = vi.fn(() => Promise.resolve(result));
  chain.then = (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject);
  return chain;
}

const UNIT_STAFF = {
  id: "unit-user-001",
  user_metadata: { role: "UNIT_STAFF", sbu_id: "sbu-001" },
};

const GRN_ID = "11111111-1111-4111-8111-111111111111";
const LIST_URL = `http://localhost/api/documents?transaction_type=grn&transaction_id=${GRN_ID}`;

describe("documents API access", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetUser.mockResolvedValue(UNIT_STAFF);
  });

  it("refuses to list documents for a transaction the caller cannot access", async () => {
    mockRpc.mockResolvedValue({ data: false, error: null });

    const { GET } = await import("../../app/api/documents/route");
    const res = await GET(new Request(LIST_URL, { headers: { Authorization: "Bearer token" } }));

    expect(res.status).toBe(403);
    expect(mockRpc).toHaveBeenCalledWith("has_transaction_access", {
      p_user_id: "unit-user-001",
      p_transaction_type: "grn",
      p_transaction_id: GRN_ID,
    });
    expect(mockFrom).not.toHaveBeenCalled();
    expect(mockStorageFrom).not.toHaveBeenCalled();
  });

  it("lists documents with signed URLs when the caller has access", async () => {
    mockRpc.mockResolvedValue({ data: true, error: null });
    mockFrom.mockReturnValue(
      makeChain({
        data: [{ id: "doc-001", file_name: "parcel-photo-1.jpg", storage_path: "grn/a.jpg" }],
        error: null,
      }),
    );
    mockCreateSignedUrl.mockResolvedValue({ data: { signedUrl: "https://signed/a.jpg" } });

    const { GET } = await import("../../app/api/documents/route");
    const res = await GET(new Request(LIST_URL, { headers: { Authorization: "Bearer token" } }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      expect.objectContaining({ id: "doc-001", url: "https://signed/a.jpg" }),
    ]);
    expect(mockStorageFrom).toHaveBeenCalledWith("hgl-wms");
  });

  it("refuses to attach a document to a transaction the caller cannot access", async () => {
    mockRpc.mockResolvedValue({ data: false, error: null });

    const form = new FormData();
    form.append("file", new File(["%PDF-1.4"], "note.pdf", { type: "application/pdf" }));
    form.append("transaction_type", "grn");
    form.append("transaction_id", GRN_ID);

    const { POST } = await import("../../app/api/documents/route");
    const res = await POST(
      new Request("http://localhost/api/documents", {
        method: "POST",
        headers: { Authorization: "Bearer token" },
        body: form,
      }),
    );

    expect(res.status).toBe(403);
    expect(mockStorageFrom).not.toHaveBeenCalled();
  });

  it("deletes a document from the same bucket it was uploaded to", async () => {
    mockRemove.mockResolvedValue({ error: null });
    mockFrom.mockImplementation((table: string) => {
      if (table === "return_requests") {
        return makeChain({ data: { status: "PENDING_APPROVAL" }, error: null });
      }
      return makeChain({
        data: {
          id: "doc-002",
          storage_path: "return_request/rr-001/note.pdf",
          uploaded_by: "unit-user-001",
          transaction_type: "return_request",
          transaction_id: "rr-001",
          document_label: "Return note",
        },
        error: null,
      });
    });

    const { DELETE } = await import("../../app/api/documents/[id]/route");
    const res = await DELETE(
      new Request("http://localhost/api/documents/doc-002", {
        method: "DELETE",
        headers: { Authorization: "Bearer token" },
      }),
      { params: Promise.resolve({ id: "doc-002" }) },
    );

    expect(res.status).toBe(200);
    expect(mockStorageFrom).toHaveBeenCalledWith("hgl-wms");
    expect(mockRemove).toHaveBeenCalledWith(["return_request/rr-001/note.pdf"]);
  });
});
