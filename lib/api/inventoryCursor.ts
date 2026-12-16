const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Cursor {
  scope: string;
  search: string;
  name: string;
  id: string;
}

export function validInventoryId(value: string): boolean {
  return UUID.test(value);
}

export function readInventoryCursor(value: string | null, scope: string, search: string) {
  if (value === null) return null;
  if (value.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid cursor");
  try {
    const cursor: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (
      typeof cursor !== "object" ||
      cursor === null ||
      !("scope" in cursor && cursor.scope === scope) ||
      !("search" in cursor && cursor.search === search) ||
      !("name" in cursor && typeof cursor.name === "string") ||
      !("id" in cursor && typeof cursor.id === "string" && UUID.test(cursor.id))
    ) {
      throw new Error("Invalid cursor");
    }
    return { name: cursor.name, id: cursor.id };
  } catch {
    throw new Error("Invalid cursor");
  }
}

export function writeInventoryCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}
