import { expect, it, vi } from "vitest";
import { createTestD1 } from "../../helpers/d1";
import type { Env } from "../../../src/platform/env";
import {
  processRecurringMerchants,
  safelyKickRecurringMerchants,
} from "../../../src/features/classification/recurring-merchant-service";
import { clearAiClassificationResults } from "../../../src/features/classification/ai-service";
import { getAiClassificationSettings } from "../../../src/features/classification/ai-repository";
import { getRecurringExpenses } from "../../../src/features/activity/recurring-service";
import { taipeiDay } from "../../../src/features/bank/stale-authorization";
import { shiftMonth } from "../../../src/features/activity/recurring";

it("未啟用 AI 自動分類也會判斷定期扣款商家，每個商家只送名稱一次", async () => {
  const { binding: db, mf } = await createTestD1();
  try {
    // 定期支出以實際今天推算，避免使用固定日期。
    const now = new Date();
    const month = taipeiDay(now.toISOString())!.slice(0, 7);
    const merchants: string[] = [];
    let judge = (_merchant: string): unknown => ({});
    const send = vi.fn(async () => undefined);
    const env = {
      DB: db,
      AI: {
        run: async (
          _model: string,
          request: { messages: { content: string }[] },
        ) => {
          const merchant = request.messages[1].content;
          merchants.push(merchant);
          return judge(merchant);
        },
      },
      SYNC_QUEUE: { send },
    } as unknown as Env;
    const kicked = async (at = now) => {
      send.mockClear();
      await safelyKickRecurringMerchants(env, at);
      return send.mock.calls.length > 0;
    };
    const insert = (
      id: string,
      months: number,
      day: string,
      amount: number,
      text: string,
      stamp = "2026-01-01T00:00:00Z",
      account = "card-1",
    ) =>
      db
        .prepare(
          `INSERT INTO bank_transactions (id, connector_id, account_id, source_id, posted_date, amount, currency, description, created_at, updated_at)
           VALUES (?, 'esun', ?, ?, ?, ?, 'TWD', ?, ?, ?)`,
        )
        .bind(
          id,
          account,
          id,
          shiftMonth(month, -months) + day,
          amount,
          text,
          stamp,
          stamp,
        );
    expect(await kicked()).toBe(false);
    await db.batch([
      db.prepare(
        `INSERT INTO bank_accounts (id, connector_id, source_id, account_type, currency, created_at, updated_at)
         VALUES ('card-1', 'esun', 'card-1', 'credit', 'TWD', '2026-01-01', '2026-01-01'),
                ('savings-1', 'esun', 'savings-1', 'savings', 'TWD', '2026-01-01', '2026-01-01')`,
      ),
      insert("sub-1", 2, "-05", -640, "SAMPLEAPP* PRO"),
      insert("sub-2", 1, "-05", -3200, "SAMPLEAPP* PRO"),
      insert("shop-1", 2, "-08", -90, "範例雜貨"),
      insert("shop-2", 1, "-08", -70, "範例雜貨"),
      insert("bad-1", 2, "-14", -300, "範例商行"),
      insert("bad-2", 1, "-14", -300, "範例商行"),
      // 轉帳對象不送出。
      insert("xfer-1", 2, "-11", -500, "轉帳 範例友人"),
      insert("xfer-2", 1, "-11", -500, "轉帳 範例友人"),
      insert("name-1", 2, "-17", -500, "範例*人", undefined, "savings-1"),
      insert("name-2", 1, "-17", -500, "範例*人", undefined, "savings-1"),
      insert("no-1", 2, "-20", -500, "0001234567890", undefined, "savings-1"),
      insert("no-2", 1, "-20", -500, "0001234567890", undefined, "savings-1"),
    ]);
    expect((await getAiClassificationSettings(db)).enabled).toBe(0);
    expect(await kicked()).toBe(true);

    // 暫時錯誤由下一次 Cron 重試；額度用完則等到隔天。
    judge = () => {
      throw new Error("AiError: 3040: Capacity temporarily exceeded");
    };
    expect(await processRecurringMerchants(env, now)).toEqual({
      status: "paused",
    });
    expect(await kicked()).toBe(true);
    judge = () => {
      throw Object.assign(new Error("AiError: 3036"), { internalCode: 3036 });
    };
    expect(await processRecurringMerchants(env, now)).toEqual({
      status: "paused",
    });
    expect(await kicked()).toBe(false);
    const nextDay = new Date(now.getTime() + 86_400_000);
    expect(await kicked(nextDay)).toBe(true);
    expect((await getRecurringExpenses(db)).active).toEqual([]);
    await db
      .prepare("UPDATE ai_classification_settings SET quota_used = 0")
      .run();

    merchants.length = 0;
    judge = (merchant) => ({
      choices: [
        {
          message: {
            // 無法解讀的回答不寫入，下次同步後再判斷。
            content:
              merchant === "範例商行"
                ? "{}"
                : JSON.stringify({
                    recurring: merchant.startsWith("SAMPLEAPP"),
                    name: "Sample App",
                  }),
          },
        },
      ],
    });
    // 預設批次進行中不判斷，避免讀取時即時重算整年交易。
    await db
      .prepare(
        "INSERT INTO scheduled_sync_batches (id, created_at) VALUES ('open', '2026-01-01')",
      )
      .run();
    expect(await kicked()).toBe(false);
    expect((await processRecurringMerchants(env, now)).status).toBe("paused");
    expect(merchants).toEqual([]);
    await db.prepare("DELETE FROM scheduled_sync_batches").run();

    // 判斷與更新清單分成兩則訊息。
    expect(await processRecurringMerchants(env, now)).toEqual({
      status: "continue",
      progress: { skip: 1, watermark: "2026-01-01T00:00:00Z" },
    });
    expect((await getRecurringExpenses(db)).active).toEqual([]);
    expect([...merchants].sort()).toEqual(
      ["SAMPLEAPP* PRO", "範例商行", "範例雜貨"].sort(),
    );
    expect((await getAiClassificationSettings(db)).quotaUsed).toBe(3);
    // 額度用完時仍可更新清單，不需要再呼叫 AI。
    await db
      .prepare("UPDATE ai_classification_settings SET quota_used = 2000")
      .run();
    expect(await kicked()).toBe(true);
    expect(
      await processRecurringMerchants(env, now, {
        skip: 1,
        watermark: "2026-01-01T00:00:00Z",
      }),
    ).toEqual({
      status: "continue",
      progress: { skip: 1, watermark: "2026-01-01T00:00:00Z" },
    });
    expect(await kicked()).toBe(false);
    await db
      .prepare("UPDATE ai_classification_settings SET quota_used = 3")
      .run();
    expect(merchants).toHaveLength(3);
    const expenses = await getRecurringExpenses(db);
    expect(expenses.monthly).toBe(3200);
    expect(expenses.active).toMatchObject([
      { name: "Sample App", originalName: "SAMPLEAPP* PRO", amount: 3200 },
    ]);
    expect(
      (
        await processRecurringMerchants(env, now, {
          skip: 1,
          watermark: "2026-01-01T00:00:00Z",
        })
      ).status,
    ).toBe("done");
    expect(merchants).toHaveLength(3);
    expect(await kicked()).toBe(false);

    // 同步到新交易後只再問沒有結果的商家。
    await insert(
      "later",
      0,
      "-01",
      -10,
      "單次消費",
      "2026-01-02T00:00:00Z",
    ).run();
    expect(await kicked()).toBe(true);
    merchants.length = 0;
    await processRecurringMerchants(env, now);
    expect(merchants).toEqual(["範例商行"]);

    // 只剩一次額度且回答無法解讀時，還沒問到的商家留待隔天。
    await db.batch([
      insert("new-1", 2, "-23", -100, "範例會館", "2026-01-03T00:00:00Z"),
      insert("new-2", 1, "-23", -100, "範例會館", "2026-01-03T00:00:00Z"),
      db.prepare("UPDATE ai_classification_settings SET quota_used = 1999"),
    ]);
    const answer = judge;
    judge = () => ({});
    expect(await processRecurringMerchants(env, now)).toEqual({
      status: "continue",
      progress: { skip: 1, watermark: "2026-01-03T00:00:00Z" },
    });
    expect(
      (
        await processRecurringMerchants(env, now, {
          skip: 1,
          watermark: "2026-01-03T00:00:00Z",
        })
      ).status,
    ).toBe("paused");
    expect(await kicked(nextDay)).toBe(true);

    // 兩則訊息之間同步到新交易時清單可能改變，從頭問起。
    await db
      .prepare("UPDATE ai_classification_settings SET quota_used = 0")
      .run();
    merchants.length = 0;
    await processRecurringMerchants(env, now, {
      skip: 1,
      watermark: "2026-01-01T00:00:00Z",
    });
    expect(merchants).toHaveLength(2);

    // 判斷寫入失敗時，已呼叫的次數仍計入用量。
    judge = answer;
    await db.batch([
      db.prepare("UPDATE ai_classification_settings SET quota_used = 0"),
      db.prepare(
        "CREATE TRIGGER fail_judgment BEFORE INSERT ON ai_recurring_merchants BEGIN SELECT RAISE(ABORT, 'synthetic'); END",
      ),
    ]);
    merchants.length = 0;
    await expect(processRecurringMerchants(env, now)).rejects.toThrow();
    expect(merchants.length).toBeGreaterThan(0);
    expect((await getAiClassificationSettings(db)).quotaUsed).toBe(
      merchants.length,
    );
    await db.prepare("DROP TRIGGER fail_judgment").run();

    // 清除 AI 分類結果只影響活動分類。
    await clearAiClassificationResults(db);
    expect((await getRecurringExpenses(db, true)).active).toMatchObject([
      { name: "Sample App", amount: 3200 },
    ]);
  } finally {
    await mf.dispose();
  }
}, 60_000);
