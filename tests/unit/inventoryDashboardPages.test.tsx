import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));

const product = (n: number) => ({
  id: `product-${n}`,
  product_id: `product-${n}`,
  name: `Product ${n}`,
  product_name: `Product ${n}`,
  sku: `SKU-${n}`,
  unit_of_measure: "unit",
  stock_quantity: 0,
  low_stock_threshold: 0,
  quantity: 0,
  unit_cost: null,
  is_active: true,
  warehouse_location: "A1",
  sbu_id: "sbu",
  sbu_name: "Business unit",
  sbu_code: "BU",
});

describe("inventory dashboard pages", () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    localStorage.setItem("access_token", "token");
  });
  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("shows all-record corporate totals while appending rows", async () => {
    localStorage.setItem("user_role", "ADMIN");
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/admin/sbus") return Response.json([]);
      return Response.json({
        items: [product(url.includes("cursor=") ? 2 : 1)],
        summary: { count: 1203, activeCount: 1100, quantity: 2345, lowStockCount: 11, value: 100 },
        nextCursor: url.includes("cursor=") ? null : "next",
      });
    });
    const { default: Page } = await import("../../app/admin/products/page");
    render(React.createElement(Page));
    await screen.findByText("1203");
    expect(screen.getByText("Product 1")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("Product 2");
    expect(screen.getByText("Product 1")).toBeDefined();
    expect(screen.getByText("1203")).toBeDefined();
  }, 15000);

  it("keeps zero-quantity stock visible and replaces totals on server search", async () => {
    localStorage.setItem("user_role", "BU_MANAGER");
    fetchMock.mockImplementation(async (input) => {
      const searched = String(input).includes("search=SKU-2");
      return Response.json({
        items: [product(searched ? 2 : 1)],
        summary: { count: searched ? 1 : 1203, quantity: 0, value: 0 },
        nextCursor: searched ? null : "next",
      });
    });
    const { default: Page } = await import("../../app/bu/stock/page");
    render(React.createElement(Page));
    await screen.findByText("1203");
    expect(screen.getByText("SKU-1")).toBeDefined();
    fireEvent.change(screen.getByPlaceholderText("Search by product name or SKU…"), {
      target: { value: "SKU-2" },
    });
    await screen.findByText("SKU-2");
    await waitFor(() => expect(screen.queryByText("1203")).toBeNull());
    expect(screen.queryByText("SKU-1")).toBeNull();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("ignores an older search response that arrives after a newer search", async () => {
    localStorage.setItem("user_role", "BU_MANAGER");
    let resolveOld: ((value: Response) => void) | undefined;
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("search=old")) {
        return new Promise<Response>((resolve) => {
          resolveOld = resolve;
        });
      }
      const n = url.includes("search=new") ? 2 : 1;
      return Response.json({
        items: [product(n)],
        summary: { count: n, quantity: 0, value: 0 },
        nextCursor: null,
      });
    });
    const { default: Page } = await import("../../app/bu/stock/page");
    render(React.createElement(Page));
    await screen.findByText("SKU-1");
    const search = screen.getByPlaceholderText("Search by product name or SKU…");
    fireEvent.change(search, { target: { value: "old" } });
    await waitFor(() => expect(resolveOld).toBeDefined());
    fireEvent.change(search, { target: { value: "new" } });
    await screen.findByText("SKU-2");
    await act(async () => {
      resolveOld?.(
        Response.json({
          items: [product(3)],
          summary: { count: 3, quantity: 0, value: 0 },
          nextCursor: null,
        }),
      );
    });
    expect(screen.getByText("SKU-2")).toBeDefined();
    expect(screen.queryByText("SKU-3")).toBeNull();
  });

  it("shows a retryable error instead of an empty success when stock fails", async () => {
    localStorage.setItem("user_role", "BU_MANAGER");
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: "Database unavailable" }, { status: 500 }),
    );
    fetchMock.mockResolvedValueOnce(
      Response.json({
        items: [product(1)],
        summary: { count: 1, quantity: 0, value: 0 },
        nextCursor: null,
      }),
    );
    const { default: Page } = await import("../../app/bu/stock/page");
    render(React.createElement(Page));
    await screen.findByText("Database unavailable");
    expect(screen.queryByText("No stock held by this SBU yet.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("SKU-1");
  });
});
