import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unstable_splitSqlQuery } from "wrangler";
import { createTestD1, readMigrations } from "../../helpers/d1";
import {
  classificationOverrideLookupIds,
  classifyTransactions,
  type ClassifiedTransaction,
} from "../../../src/features/classification/service";
import {
  listClassificationOverrides,
  listEnabledClassificationRules,
} from "../../../src/features/classification/repository";

async function classifyWithDb(
  db: D1Database,
  transactions: ClassifiedTransaction[],
) {
  const [overrides, rules] = await Promise.all([
    listClassificationOverrides(
      db,
      classificationOverrideLookupIds(transactions),
    ),
    listEnabledClassificationRules(db),
  ]);
  return classifyTransactions(transactions, overrides, rules);
}

const migrations = readMigrations();
const categoryMigration = migrations.findIndex((sql) =>
  sql.includes("system:bank:reward-keywords"),
);

describe("回饋與捐款系統分類（隔離 D1）", () => {
  let harness: Awaited<ReturnType<typeof createTestD1>>;
  let db: D1Database;

  beforeAll(async () => {
    // Start before the migration with a user-created 回饋 category in use.
    harness = await createTestD1(
      undefined,
      migrations.slice(0, categoryMigration),
    );
    db = harness.binding;
    const now = "2026-10-01T00:00:00.000Z";
    await db.batch([
      db
        .prepare(
          `INSERT INTO classification_categories (id, label, sort_order, is_system, created_at, updated_at)
           VALUES ('user:reward', '回饋', 18, 0, ?, ?)`,
        )
        .bind(now, now),
      db
        .prepare(
          `INSERT INTO classification_overrides (id, target_type, target_id, category_id, created_at, updated_at)
           VALUES ('override-1', 'bank_transaction', 'card-cashback', 'user:reward', ?, ?)`,
        )
        .bind(now, now),
      db
        .prepare(
          `INSERT INTO classification_rules (id, category_id, target_type, field, operator, pattern, priority, enabled, is_system, source, created_at, updated_at)
           VALUES ('user-rule-1', 'user:reward', 'bank_transaction', 'description', 'contains', '幣倍卡', 1000, 1, 0, 'user', ?, ?)`,
        )
        .bind(now, now),
    ]);
    for (const sql of migrations.slice(categoryMigration)) {
      const statements = unstable_splitSqlQuery(sql)
        .map((statement) => statement.trim())
        .filter(Boolean)
        .map((statement) => db.prepare(statement));
      await db.batch(statements);
    }
  }, 60_000);

  afterAll(async () => {
    await harness?.mf.dispose();
  });

  it("自訂「回饋」併入系統分類，保留分類覆寫與規則", async () => {
    const categories = await db
      .prepare(
        "SELECT id, label, is_system FROM classification_categories WHERE label IN ('回饋', '捐款') ORDER BY id",
      )
      .all();
    expect(categories.results).toEqual([
      { id: "donation", label: "捐款", is_system: 1 },
      { id: "reward", label: "回饋", is_system: 1 },
    ]);
    expect(
      await db
        .prepare(
          "SELECT category_id FROM classification_overrides WHERE id = 'override-1'",
        )
        .first("category_id"),
    ).toBe("reward");
    expect(
      await db
        .prepare(
          "SELECT category_id, priority FROM classification_rules WHERE id = 'user-rule-1'",
        )
        .first(),
    ).toEqual({ category_id: "reward", priority: 1000 });
  });

  it("系統規則分出繳款入帳、折抵回饋、電子支付儲值、Uber Eats 與超商", async () => {
    const cases: Array<[id: string, description: string, amount: number]> = [
      ["payment", "信用卡繳款入帳", 1_000],
      ["discount", "信用卡消費折抵_範例電信", 50],
      ["withdraw", "一卡通Money提領", 300],
      ["topUp", "全支付儲值", -500],
      ["eats", "UBER *EATS", -250],
      // Rides keep the existing transport keyword.
      ["ride", "UBER *TRIP", -300],
      ["donation", "範例基金會捐款", -1_000],
      // Paying a merchant through an e-wallet is not a top-up.
      ["walletPayment", "全支付﹘範例商行", -200],
      // A station name in the store name must not win over the store.
      ["stationStore", "全家便利商店－範例台鐵站", -60],
      ["hiLife", "萊爾富－範例店", -60],
      ["supermarket", "範例超市", -300],
    ];
    const result = await classifyWithDb(
      db,
      cases.map(([id, description, amount]) => ({
        id,
        description,
        counterparty: description,
        sourceId: "card",
        amount,
      })),
    );

    expect(
      Object.fromEntries(cases.map(([id]) => [id, result.get(id)?.categoryId])),
    ).toEqual({
      payment: "transfer",
      discount: "reward",
      withdraw: "transfer",
      topUp: "transfer",
      eats: "food",
      ride: "transport",
      donation: "donation",
      walletPayment: "other",
      stationStore: "shopping",
      hiLife: "shopping",
      supermarket: "shopping",
    });
    expect(result.get("payment")?.excludedFromCalculation).toBe(true);
  });

  it("投資關鍵字的 ETF 不誤中英文商店名，關鍵字規則不比對來源 ID 中的雜湊", async () => {
    const cases: Array<[id: string, description: string, sourceId: string]> = [
      ["etf", "元大台灣50ETF", "bank:tx:1"],
      ["streaming", "NETFLIX.COM", "card:tx:2"],
      // "fee" inside a hashed source ID is not a fee.
      ["hashedId", "範例商行", "bank:deposit:tx:90fee3a1:1"],
    ];
    const result = await classifyWithDb(
      db,
      cases.map(([id, description, sourceId]) => ({
        id,
        description,
        counterparty: description,
        sourceId,
        amount: -100,
      })),
    );

    expect(
      Object.fromEntries(cases.map(([id]) => [id, result.get(id)?.categoryId])),
    ).toEqual({ etf: "investment", streaming: "other", hashedId: "other" });
  });

  it("證券交割、定期定額買股與申購款項預設歸為投資並排除計算，股利、捐款與處理費維持計入", async () => {
    const cases: Array<[id: string, description: string, amount: number]> = [
      ["stockPay", "股票款 · 9A95-範例證券", -42_000],
      ["brokerTransfer", "證券交割款轉出", -50_000],
      ["dcaBuy", "定期買股 · 9A95", -5_000],
      ["dcaFund", "基金定期定額扣款", -3_000],
      ["ipoHold", "申購預扣", -100_000],
      ["ipoRefund", "申購退還 · 範例股票", 100_000],
      ["dividend", "股票股利", 3_200],
      ["fundDist", "基金配息", 1_500],
      ["dcaDonation", "範例基金會定期定額捐款", -1_000],
      ["ipoHandlingFee", "新股申購處理費", -20],
      ["ipoFee", "申購手續費", -50],
      ["highYieldDca", "高股息ETF定期定額扣款", -3_000],
      ["politicalDca", "定期定額政治獻金", -500],
    ];
    const result = await classifyWithDb(
      db,
      cases.map(([id, description, amount]) => ({
        id,
        description,
        counterparty: description,
        sourceId: "bank",
        amount,
      })),
    );

    expect(
      Object.fromEntries(
        cases.map(([id]) => [
          id,
          {
            categoryId: result.get(id)?.categoryId,
            excluded: Boolean(result.get(id)?.excludedFromCalculation),
          },
        ]),
      ),
    ).toEqual({
      stockPay: { categoryId: "investment", excluded: true },
      brokerTransfer: { categoryId: "investment", excluded: true },
      dcaBuy: { categoryId: "investment", excluded: true },
      dcaFund: { categoryId: "investment", excluded: true },
      ipoHold: { categoryId: "investment", excluded: true },
      ipoRefund: { categoryId: "investment", excluded: true },
      dividend: { categoryId: "other-income", excluded: false },
      fundDist: { categoryId: "other-income", excluded: false },
      dcaDonation: { categoryId: "donation", excluded: false },
      ipoHandlingFee: { categoryId: "other", excluded: false },
      ipoFee: { categoryId: "fee", excluded: false },
      highYieldDca: { categoryId: "investment", excluded: true },
      politicalDca: { categoryId: "donation", excluded: false },
    });
  });
});
