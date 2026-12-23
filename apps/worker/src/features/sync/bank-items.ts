import {
  bankSyncItems,
  parseDisabledItems,
  type ConnectorId,
} from "@taiwan-fin-hub/shared";
import { withBankItems } from "../../sources/bank-items";
import { createDrizzle, syncJobs } from "../../db";
import { and, eq } from "drizzle-orm";
import type { SyncOutcome } from "./types";

export async function runWithBankItems(
  db: D1Database,
  id: ConnectorId,
  task: () => Promise<SyncOutcome>,
  onSaved?: (result: SyncOutcome) => void,
) {
  if (!bankSyncItems(id).length) {
    const result = await task();
    onSaved?.(result);
    return result;
  }
  const job = await createDrizzle(db)
    .select({ disabled: syncJobs.disabledBankItems })
    .from(syncJobs)
    .where(and(eq(syncJobs.connectorId, id), eq(syncJobs.scope, "all")))
    .get();
  return withBankItems(
    id,
    parseDisabledItems(job?.disabled ?? "[]"),
    task,
    onSaved,
  );
}
