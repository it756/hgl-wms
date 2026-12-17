import { supabaseAdmin } from "../supabaseServer";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * Whether the user may see or attach documents on a transaction, as decided by
 * the has_transaction_access database function (migration 008): Warehouse
 * Manager, Finance Manager and Admin have access to every transaction; BU
 * Manager and Unit Staff only to transactions in their own SBU.
 * Throws when the check itself fails, so callers never treat an error as access.
 */
export async function canAccessTransaction(
  userId: string,
  transactionType: string,
  transactionId: string,
): Promise<boolean> {
  const { data, error } = await supabaseAdmin.rpc("has_transaction_access", {
    p_user_id: userId,
    p_transaction_type: transactionType,
    p_transaction_id: transactionId,
  });
  if (error) throw error;
  return data === true;
}
