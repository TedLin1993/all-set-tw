import { reconcileSingleCardSummaryAccountStatements } from "../../features/sync/card-reconciliation";

export function reconcileHncbSingleCardSummaryAccountStatements(
  db: D1Database,
) {
  return reconcileSingleCardSummaryAccountStatements(db, "hncb");
}
