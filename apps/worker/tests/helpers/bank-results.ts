import { refreshBankResults } from "../../src/features/bank/service";

async function readPublished(db: D1Database) {
  const [results, matches] = await db.batch<Record<string, unknown>>([
    db.prepare("SELECT * FROM bank_transaction_results ORDER BY 1"),
    db.prepare("SELECT * FROM bank_transaction_matches ORDER BY 1, 2"),
  ]);
  return { results: results!.results, matches: matches!.results };
}

/** 依待算範圍重算，回傳發布內容與隨後全量重算的內容供比對。 */
export async function refreshAndRecomputeAll(db: D1Database) {
  await refreshBankResults(db);
  const partial = await readPublished(db);
  await db
    .prepare(
      "UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''",
    )
    .run();
  await refreshBankResults(db);
  return { partial, full: await readPublished(db) };
}
