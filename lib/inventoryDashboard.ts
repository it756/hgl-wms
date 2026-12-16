export interface InventorySummary {
  count: number;
  quantity: number;
  value: number;
}

export interface CatalogueSummary extends InventorySummary {
  activeCount: number;
  lowStockCount: number;
}

export interface InventoryPage<T, S extends InventorySummary> {
  items: T[];
  summary: S;
  nextCursor: string | null;
}

export const INVENTORY_PAGE_SIZE = 50;
