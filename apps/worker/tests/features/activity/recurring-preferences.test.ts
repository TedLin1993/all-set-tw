import { finalizeDefaultScheduleBatch } from "../../../src/features/sync/scheduling/batch-finalization";
import type { Env } from "../../../src/platform/env";
import {
  bankAccountRecord,
  bankTransactionRecord,
} from "../../../src/features/sync/record-mapper";
import { persistStagedSyncWrite } from "../../../src/features/sync/persistence";
import { taipeiDay } from "../../../src/features/bank/stale-authorization";
import { shiftMonth } from "../../../src/features/activity/recurring";
import {
  beginRecurringSnapshot,
  saveManualRecurring,
  finishRecurringSnapshot,
  readRecurringSnapshot,
  saveRecurringPreference,
} from "../../../src/features/activity/repository";
import { expect, it } from "vitest";
import { createTestD1 } from "../../helpers/d1";
import { activityRoutes } from "../../../src/features/activity/route";

const judgeAsRecurring = (db: D1Database) =>
  db
    .prepare(
      "INSERT INTO ai_recurring_merchants (merchant, recurring, model, created_at) VALUES ('虛構服務', 1, 'test', '2026-01-01')",
    )
    .run();

it("跨裝置更新僅改指定欄位，舊設定不覆蓋復原決定，刪除帳戶時一併清除", async () => {
  const { binding: db, mf } = await createTestD1();
  try {
    await db
      .prepare(
        "INSERT INTO bank_accounts (id, connector_id, source_id, created_at, updated_at) VALUES ('sample', 'test', 'test', '2026-01-01', '2026-01-01')",
      )
      .run();
    const key = JSON.stringify(["sample", "TWD", "虛構服務"]) + ":320";
    const request = (init?: RequestInit) =>
      activityRoutes.request("/activity/recurring-preferences", init, {
        DB: db,
      });
    const read = async () => (await request()).json();
    const patch = async (changes: object, onlyIfMissing = false) =>
      request({
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key, changes, onlyIfMissing }),
      });
    expect((await patch({ name: "舊名稱" }, true)).status).toBe(200);
    expect((await patch({ excluded: true })).status).toBe(200);
    expect(await read()).toMatchObject({
      [key]: { name: "舊名稱", excluded: true },
    });
    await patch({ excluded: false, cancelledAt: "2026-04-20" });
    await patch({ name: "新名稱" });
    await patch({ excluded: true, name: "其他裝置舊值" }, true);
    expect(await read()).toMatchObject({
      [key]: { excluded: false, name: "新名稱", cancelledAt: "2026-04-20" },
    });
    expect((await patch({ cancelledAt: "錯誤日期" })).status).toBe(400);
    await patch({ cancelledAt: null, name: null });
    expect(await read()).toMatchObject({
      [key]: { cancelledAt: null, name: null },
    });
    await db.prepare("DELETE FROM bank_accounts WHERE id='sample'").run();
    expect(await read()).toEqual({});
  } finally {
    await mf.dispose();
  }
}, 60000);

it("首次查詢建立快照，只有預設批次結案與手動分析會更新辨識結果", async () => {
  const { binding: db, mf } = await createTestD1();
  try {
    await judgeAsRecurring(db);
    const now = new Date().toISOString();
    const month = taipeiDay(now)!.slice(0, 7);
    const account = bankAccountRecord(
      "sinopac",
      { sourceId: "sample", currency: "TWD", accountType: "credit" },
      now,
    );
    const transactions = [1, 2, 3].map((n) =>
      bankTransactionRecord(
        "sinopac",
        {
          accountId: "sample",
          sourceId: String(n),
          description: "虛構服務",
          amount: -200,
          currency: "TWD",
          status: "posted",
          postedDate: shiftMonth(month, -n) + "-05",
        },
        now,
      ),
    );
    await persistStagedSyncWrite(db, { records: [account, ...transactions] });
    expect(await readRecurringSnapshot(db)).toBeUndefined();
    const report = async (refresh = false) =>
      (
        await activityRoutes.request(
          "/activity/recurring-expenses" + (refresh ? "/analyze" : ""),
          { method: refresh ? "POST" : "GET" },
          { DB: db },
        )
      ).json();
    expect(await report()).toMatchObject({
      monthly: 200,
      analyzedAt: expect.any(String),
    });
    const snapshot = await readRecurringSnapshot(db);
    const item = snapshot!.items![0];
    await persistStagedSyncWrite(db, { records: [account, ...transactions] });
    expect(await report()).toMatchObject({
      monthly: 200,
      active: [{ key: item.key }],
    });
    const write = (path: string, method: string, body?: object) =>
      activityRoutes.request(
        "/activity/" + path,
        {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
        { DB: db },
      );
    const path = "recurring-expenses/manual";
    const input = {
      name: item.name,
      amount: 12000,
      kind: "生活帳單",
      interval: 12,
      next: taipeiDay(now),
      accountId: null,
    };
    expect(
      (await write(path, "POST", { ...input, currency: "TWD" })).status,
    ).toBe(400);
    expect((await write(path, "POST", { ...input, interval: 5 })).status).toBe(
      400,
    );
    const { id } = (await (await write(path, "POST", input)).json()) as {
      id: string;
    };
    expect(await report()).toMatchObject({
      monthly: 1200,
      suggestions: [{ manualKey: id, autoKey: item.key }],
    });
    const patch = async (changes: object) =>
      expect(
        (
          await write("recurring-preferences", "PATCH", {
            key: item.key,
            changes,
          })
        ).status,
      ).toBe(200);
    await patch({ manualId: id });
    expect(await report(true)).toMatchObject({
      monthly: 200,
      remaining: item.next >= taipeiDay(now)! ? 200 : 0,
      active: [
        {
          key: item.key,
          mergedKey: id,
          history: item.history,
          amount: item.amount,
          interval: item.interval,
          next: item.next,
          kind: input.kind,
        },
      ],
    });
    expect(
      (await write(path + "/" + id, "PUT", { ...input, amount: 6000 })).status,
    ).toBe(200);
    expect(await report()).toMatchObject({ monthly: 200 });
    await patch({ manualId: null });
    expect(await report()).toMatchObject({
      monthly: 700,
      suggestions: [{ manualKey: id, autoKey: item.key }],
      active: expect.arrayContaining([
        expect.objectContaining({
          key: id,
          amount: 6000,
          interval: 12,
          anchor: input.next,
        }),
      ]),
    });
    await patch({ distinctId: id });
    expect(await report()).toMatchObject({ monthly: 700, suggestions: [] });
    await patch({ manualId: id, distinctId: null });
    expect((await write(path + "/" + id, "DELETE")).status).toBe(200);
    expect(await report()).toMatchObject({
      monthly: 200,
      active: [{ key: item.key }],
    });
    for (const changes of [
      { amount: 1200 },
      { interval: 6 },
      { next: taipeiDay(now) },
    ]) {
      expect(
        (
          await write("recurring-preferences", "PATCH", {
            key: item.key,
            changes,
          })
        ).status,
      ).toBe(400);
    }
    await patch({ kind: "固定轉帳" });
    expect(await report(true)).toMatchObject({
      monthly: 200,
      active: [{ interval: 1, amount: 200, next: item.next, kind: "固定轉帳" }],
    });
    await patch({ kind: null });
    expect(await report()).toMatchObject({
      monthly: 200,
      active: [{ interval: 1, amount: 200 }],
    });
    const refreshed = await readRecurringSnapshot(db);
    await saveRecurringPreference(db, account.recordKey, {
      key: item.key,
      changes: { excluded: true },
    });
    expect(await report()).toMatchObject({
      monthly: 0,
      excluded: [{ key: item.key }],
    });
    expect((await readRecurringSnapshot(db))?.token).toBe(refreshed!.token);
    // 只剩一期時不再符合規律扣款。
    await db.batch(
      transactions
        .slice(0, 2)
        .map(({ recordKey }) =>
          db
            .prepare(
              "INSERT INTO bank_transaction_preferences(transaction_id,excluded_from_calculation,created_at,updated_at) VALUES (?,1,?,?)",
            )
            .bind(recordKey, now, now),
        ),
    );
    expect(await report()).toMatchObject({
      analyzedAt: refreshed!.analyzedAt,
      excluded: [{ key: item.key }],
    });
    await db.batch([
      db
        .prepare(
          "INSERT INTO scheduled_sync_batches(id,created_at) VALUES ('batch',?)",
        )
        .bind(now),
      db
        .prepare(
          "INSERT INTO scheduled_sync_batch_results(batch_id,job_id,connector_id,status,completed_at) VALUES ('batch','job','sinopac','failed',?)",
        )
        .bind(now),
    ]);
    expect(await finalizeDefaultScheduleBatch({ DB: db } as Env)).toBe(true);
    const completed = await readRecurringSnapshot(db);
    expect(completed?.items).toEqual([]);
    await db.prepare("DELETE FROM bank_transaction_preferences").run();
    expect(await finalizeDefaultScheduleBatch({ DB: db } as Env)).toBe(false);
    expect(await report()).toMatchObject({ active: [], excluded: [] });
    expect((await readRecurringSnapshot(db))?.token).toBe(completed!.token);
    expect(await report(true)).toMatchObject({ excluded: [{ key: item.key }] });
    expect(await finishRecurringSnapshot(db, snapshot!.token, [], now)).toBe(
      false,
    );
    const replacement = bankAccountRecord(
      "sinopac",
      { sourceId: "replacement", currency: "TWD", accountType: "credit" },
      now,
    );
    await persistStagedSyncWrite(db, { records: [replacement] });
    const latest = await readRecurringSnapshot(db);
    expect(
      await finishRecurringSnapshot(
        db,
        latest!.token,
        [{ ...item, accountId: replacement.recordKey }],
        now,
      ),
    ).toBe(true);
    // 暫時未辨識出方案時，使用舊鍵編輯名稱也不能把偏好移回舊帳戶。
    const moved = await readRecurringSnapshot(db);
    await finishRecurringSnapshot(db, moved!.token, [], now);
    await saveRecurringPreference(db, account.recordKey, {
      key: item.key,
      changes: { name: "新名稱" },
    });
    await db.prepare("DELETE FROM bank_transactions").run();
    await db
      .prepare("DELETE FROM bank_accounts WHERE id=?")
      .bind(account.recordKey)
      .run();
    expect(
      await db
        .prepare(
          "SELECT excluded FROM recurring_expense_preferences WHERE series_key=?",
        )
        .bind(item.key)
        .first("excluded"),
    ).toBe(1);
    await db.prepare("DELETE FROM bank_accounts").run();
    expect((await readRecurringSnapshot(db))?.items).toEqual([]);
  } finally {
    await mf.dispose();
  }
}, 60000);

it("單筆扣款立即建立預估，授權轉入帳後以原交易合併自動項目且不重複計算", async () => {
  const { binding: db, mf } = await createTestD1();
  try {
    await judgeAsRecurring(db);
    const now = new Date().toISOString();
    const month = taipeiDay(now)!.slice(0, 7);
    const account = bankAccountRecord(
      "sinopac",
      { sourceId: "sample", currency: "TWD", accountType: "credit" },
      now,
    );
    const replacement = bankAccountRecord(
      "sinopac",
      { sourceId: "replacement", currency: "TWD", accountType: "credit" },
      now,
    );
    const charge = (n: number, status: "pending" | "posted") =>
      bankTransactionRecord(
        "sinopac",
        {
          accountId: n === 0 ? "replacement" : "sample",
          sourceId: status + n,
          description: "虛構服務",
          amount: status === "posted" ? -10 : -300,
          currency: status === "posted" ? "USD" : "TWD",
          status,
          postedDate: shiftMonth(month, -n) + "-01",
        },
        now,
      );
    const pending = charge(2, "pending");
    await persistStagedSyncWrite(db, { records: [account, pending] });
    const path = "/activity/recurring-expenses";
    const request = (suffix = "", body?: object) =>
      activityRoutes.request(
        path + suffix,
        {
          method: suffix ? "POST" : "GET",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
        { DB: db },
      );
    const input = {
      transactionId: pending.recordKey,
      accountId: account.recordKey,
      name: "自訂名稱",
      kind: "生活帳單" as const,
      amount: 300,
      interval: 1 as const,
      next: shiftMonth(month, -2) + "-01",
    };
    expect(
      (await request("/manual", { ...input, accountId: null })).status,
    ).toBe(400);
    const response = await request("/manual", input);
    expect(response.status).toBe(200);
    const { id } = (await response.json()) as { id: string };
    expect((await request("/manual", input)).status).toBe(400);
    expect(await (await request()).json()).toMatchObject({
      monthly: 300,
      active: [
        {
          key: id,
          history: [
            { transactionId: pending.recordKey, amount: 300, pending: true },
          ],
        },
      ],
    });
    const posted = [2, 1, 0].map((n) => charge(n, "posted"));
    const stale = charge(3, "pending");
    await persistStagedSyncWrite(db, { records: [account, stale] });
    const inFlight = (await beginRecurringSnapshot(db, true))!;
    expect(inFlight.items).toEqual([]);
    await persistStagedSyncWrite(db, {
      records: [account, replacement, ...posted],
    });
    // 模擬資格讀取後，同帳戶出現新的入帳交易，寫入時須重驗基準日。
    expect(
      await saveManualRecurring(
        db,
        { ...input, transactionId: stale.recordKey },
        undefined,
        {
          amount: -300,
          currency: "TWD",
          status: "pending",
          token: inFlight.token,
        },
      ),
    ).toBeNull();
    const second = await request("/manual", {
      ...input,
      transactionId: posted[0].recordKey,
      name: "第二份設定",
    });
    expect(second.status).toBe(200);
    expect(
      (await request("/manual", { ...input, transactionId: stale.recordKey }))
        .status,
    ).toBe(400);
    await db
      .prepare(
        "UPDATE bank_transactions SET matched_transaction_id=? WHERE id=?",
      )
      .bind(posted[0].recordKey, pending.recordKey)
      .run();
    expect(
      await finishRecurringSnapshot(db, inFlight.token, [], now, true),
    ).toBe(false);
    expect((await readRecurringSnapshot(db))?.analyzedAt).toBe(
      inFlight.analyzedAt,
    );
    expect(await (await request()).json()).toMatchObject({
      monthly: 300,
      paused: [{ name: "第二份設定", sourceConflict: true }],
      active: [
        {
          amount: 300,
          currency: "TWD",
          history: [
            {
              transactionId: posted[0].recordKey,
              pending: false,
              amount: 10,
              currency: "USD",
            },
          ],
        },
      ],
    });
    await db
      .prepare("UPDATE recurring_expense_snapshot SET analyzed_at=NULL")
      .run();
    expect(await (await request()).json()).toMatchObject({
      active: [{ mergedKey: id, currency: "USD" }],
      paused: [{ name: "第二份設定", sourceConflict: true }],
    });
    const links = () =>
      db
        .prepare(
          "SELECT manual_id FROM recurring_expense_preferences WHERE manual_id IS NOT NULL",
        )
        .first("manual_id");
    expect(await links()).toBeNull();
    expect(await (await request("/analyze")).json()).toMatchObject({
      active: [
        {
          mergedKey: id,
          accountId: replacement.recordKey,
          currency: "USD",
          amount: 10,
          name: input.name,
          kind: input.kind,
          history: expect.arrayContaining([
            expect.objectContaining({ transactionId: posted[0].recordKey }),
          ]),
        },
      ],
    });
    expect(await links()).toBe(id);
    expect(
      (
        await request("/manual", {
          ...input,
          transactionId: posted[1].recordKey,
        })
      ).status,
    ).toBe(400);
  } finally {
    await mf.dispose();
  }
}, 60000);
