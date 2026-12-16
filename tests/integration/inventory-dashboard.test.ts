import { beforeEach, describe, expect, it, vi } from "vitest";

const { rpc, getUser, from } = vi.hoisted(() => ({
  rpc: vi.fn(),
  getUser: vi.fn(),
  from: vi.fn(),
}));
vi.mock("../../lib/supabaseServer", () => ({
  supabaseAdmin: { rpc, from },
  getUserFromAuthHeader: getUser,
}));

const sbu = "11111111-1111-1111-1111-111111111111";
const other = "22222222-2222-2222-2222-222222222222";
const unit = "33333333-3333-3333-3333-333333333333";
const productId = (i: number) => `00000000-0000-0000-0000-${i.toString(16).padStart(12, "0")}`;

async function catalogue(params = "") {
  const { GET } = await import("../../app/api/admin/products/dashboard/route");
  return GET(new Request(`http://localhost/api/admin/products/dashboard?${params}`));
}

async function stock(params = "") {
  const { GET } = await import("../../app/api/bu/stock/dashboard/route");
  return GET(new Request(`http://localhost/api/bu/stock/dashboard?${params}`));
}

describe("inventory dashboard endpoints", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getUser.mockResolvedValue({ user_metadata: { role: "ADMIN" } });
  });

  it("traverses 1,203 duplicate-name products in bounded pages with exact summaries", async () => {
    const products = Array.from({ length: 1203 }, (_, i) => ({
      id: productId(i + 1),
      name: "Lace",
    }));
    rpc.mockImplementation(async (_name, args) => {
      const start = args.p_after_id ? products.findIndex((p) => p.id === args.p_after_id) + 1 : 0;
      return {
        data: {
          items: products.slice(start, start + args.p_limit + 1),
          summary: { count: 1203, activeCount: 1202, quantity: 2406, lowStockCount: 5, value: 100 },
        },
        error: null,
      };
    });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const response = await catalogue(cursor ? `cursor=${cursor}` : "");
      expect(response.status).toBe(200);
      const page = await response.json();
      expect(page.items.length).toBeLessThanOrEqual(50);
      expect(page.summary).toMatchObject({ count: 1203, quantity: 2406, lowStockCount: 5 });
      seen.push(...page.items.map((row: { id: string }) => row.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(products.map((p) => p.id));
    expect(rpc).toHaveBeenCalledTimes(25);
  });

  it("binds cursors to filters and rejects invalid input", async () => {
    rpc.mockResolvedValue({
      data: {
        items: Array.from({ length: 51 }, (_, i) => ({ id: productId(i + 1), name: "A" })),
        summary: {},
      },
      error: null,
    });
    const page = await (await catalogue(`search=lace&sbu_id=${sbu}`)).json();
    rpc.mockClear();
    expect((await catalogue(`search=other&sbu_id=${sbu}&cursor=${page.nextCursor}`)).status).toBe(
      400,
    );
    expect((await catalogue(`search=lace&sbu_id=${other}&cursor=${page.nextCursor}`)).status).toBe(
      400,
    );
    expect((await catalogue("cursor=bad")).status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("ignores scope overrides for BU managers and unit staff", async () => {
    rpc.mockResolvedValue({
      data: { items: [], summary: { count: 0, quantity: 0, value: 0 } },
      error: null,
    });
    getUser.mockResolvedValue({ user_metadata: { role: "BU_MANAGER", sbu_id: sbu } });
    expect((await stock(`sbu_id=${other}&unit_id=${unit}`)).status).toBe(200);
    expect(rpc.mock.calls[0][1]).toMatchObject({ p_sbu_id: sbu, p_unit_id: null });
    getUser.mockResolvedValue({
      user_metadata: { role: "UNIT_STAFF", sbu_id: sbu, unit_id: unit },
    });
    expect((await stock(`sbu_id=${other}&unit_id=${other}`)).status).toBe(200);
    expect(rpc.mock.calls[1][1]).toMatchObject({ p_sbu_id: null, p_unit_id: unit });
  });

  it("reports missing scope, unauthorized users and database errors", async () => {
    getUser.mockResolvedValue({ user_metadata: { role: "BU_MANAGER", sbu_id: null } });
    expect((await stock()).status).toBe(422);
    expect((await catalogue()).status).toBe(403);
    getUser.mockResolvedValue(null);
    expect((await stock()).status).toBe(401);
    getUser.mockResolvedValue({ user_metadata: { role: "ADMIN" } });
    rpc.mockResolvedValue({ data: null, error: { message: "database failure" } });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await catalogue()).status).toBe(500);
      expect((await stock(`sbu_id=${sbu}`)).status).toBe(500);
    } finally {
      log.mockRestore();
    }
  });

  it("preserves the original product and stock array responses", async () => {
    const rows = [{ id: productId(1), product_id: productId(1) }];
    const chain = {
      select: vi.fn(),
      order: vi.fn(),
      eq: vi.fn(),
      then: (resolve: (value: { data: typeof rows; error: null }) => void) =>
        resolve({ data: rows, error: null }),
    };
    chain.select.mockReturnValue(chain);
    chain.order.mockReturnValue(chain);
    chain.eq.mockReturnValue(chain);
    from.mockReturnValue(chain);
    const { GET: productsGet } = await import("../../app/api/admin/products/route");
    const products = await productsGet(new Request("http://localhost/api/admin/products"));
    expect(await products.json()).toEqual(rows);

    getUser.mockResolvedValue({ user_metadata: { role: "BU_MANAGER", sbu_id: sbu } });
    const { GET: stockGet } = await import("../../app/api/bu/stock/route");
    const stockResponse = await stockGet(new Request("http://localhost/api/bu/stock"));
    expect(await stockResponse.json()).toEqual(rows);
  });
});
