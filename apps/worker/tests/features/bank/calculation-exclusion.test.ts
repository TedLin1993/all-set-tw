import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestD1 } from "../../helpers/d1";
import { isDefaultCalculationExcluded } from "../../../src/features/bank/calculation-service";
import { getBankPage, getBankRange } from "../../../src/features/bank/service";

describe("信用卡繳費預設排除計算（關鍵字與結構規則）", () => {
  it.each([
    "信用卡款",
    "繳卡款",
    "信用卡自動扣繳",
    "繳卡費",
    "CARD PAYMENT",
    "中信卡",
    "一銀卡款",
    "富邦卡費",
    "國泰世華卡",
    "玉山卡 10月",
    "台新信用卡款",
  ])("存款帳戶的「%s」預設不計入收支", (description) => {
    expect(
      isDefaultCalculationExcluded({
        accountType: "savings",
        amount: -1200,
        description,
      }),
    ).toBe(true);
  });

  it.each([
    "範例商店",
    "信用卡年費",
    "中信卡年費",
    "台新悠遊卡加值",
    "中信金融卡消費",
    "聯邦卡通商店",
    "國泰人壽",
  ])("存款帳戶的非卡費支出「%s」維持計入", (description) => {
    expect(
      isDefaultCalculationExcluded({
        accountType: "savings",
        amount: -1200,
        description,
      }),
    ).toBe(false);
  });

  it("存款帳戶入帳（正數）不套用存款繳卡費關鍵字排除", () => {
    expect(
      isDefaultCalculationExcluded({
        accountType: "savings",
        amount: 1200,
        description: "中信卡",
      }),
    ).toBe(false);
  });

  it.each(["自扣已入帳", "繳款入帳", "自動轉帳扣繳", "PAYMENT RECEIVED"])(
    "信用卡端正數「%s」預設不計入收支",
    (description) => {
      expect(
        isDefaultCalculationExcluded({
          accountType: "credit",
          amount: 2500,
          description,
        }),
      ).toBe(true);
    },
  );

  it.each(["全國繳費網退款", "回饋入帳", "年費減免"])(
    "信用卡端非繳款正數「%s」維持計入",
    (description) => {
      expect(
        isDefaultCalculationExcluded({
          accountType: "credit",
          amount: 500,
          description,
        }),
      ).toBe(false);
    },
  );
});

describe("信用卡繳款結構化配對（隔離 D1）", () => {
  let harness: Awaited<ReturnType<typeof createTestD1>>;
  let db: D1Database;

  beforeAll(async () => {
    harness = await createTestD1();
    db = harness.binding;
    const now = "2026-10-31T00:00:00Z";
    await db.batch([
      ...[
        // 聯邦：同銀行唯一存款帳戶（推測為扣款帳戶）
        ["ubot-sav", "ubot", "savings", "TWD", "803", "0442", "聯邦銀行"],
        ["ubot-card", "ubot", "credit", "TWD", "803", null, "聯邦銀行"],
        // 中信：同銀行唯一存款帳戶（推測為扣款帳戶）
        ["ctbc-sav", "ctbc", "savings", "TWD", "822", "8880", "中國信託銀行"],
        ["ctbc-card", "ctbc", "credit", "TWD", "822", null, "中國信託銀行"],
        // 玉山：卡端無對應同銀行存款，用來測卡端繳款入帳配對與跨行帳單備援
        ["esun-card", "esun", "credit", "TWD", "808", null, "玉山銀行"],
        // 富邦：另一家銀行存款帳戶（無任何自動扣繳設定）
        ["fubon-sav", "fubon", "savings", "TWD", "012", "1271", "台北富邦銀行"],
        // 兆豐：用來測分次繳款加總與有防護的最低應繳
        ["mega-sav", "megabank", "savings", "TWD", "017", "5566", "兆豐銀行"],
        ["mega-card", "megabank", "credit", "TWD", "017", null, "兆豐銀行"],
      ].map(
        ([
          id,
          connectorId,
          accountType,
          currency,
          bankCode,
          last4,
          institutionName,
        ]) =>
          db
            .prepare(
              `INSERT INTO bank_accounts
                 (id, connector_id, source_id, institution_name, account_type, currency, bank_code, account_last4, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              id,
              connectorId,
              id,
              institutionName,
              accountType,
              currency,
              bankCode,
              last4,
              now,
              now,
            ),
      ),
      // 帳單資料
      ...[
        // 1. 聯邦 2026-10：9264（測先排互轉，再由扣款帳戶認領帳單）
        [
          "bill-ubot-10",
          "ubot",
          "ubot-card",
          "2026-10",
          9264,
          1000,
          9264,
          1,
          "2026-10-27",
          "2026-10-10",
        ],
        // 2. 中信 2026-09：995，截止日後 5 天（9/30）才扣款，摘要只寫「網際轉」
        [
          "bill-ctbc-09",
          "ctbc",
          "ctbc-card",
          "2026-09",
          995,
          995,
          0,
          0,
          "2026-09-25",
          "2026-09-08",
        ],
        // 3. 玉山 2026-10：8421，無扣款帳戶，由他行（富邦）直接繳清（跨行帳單備援）
        [
          "bill-esun-10",
          "esun",
          "esun-card",
          "2026-10",
          8421,
          1000,
          8421,
          1,
          "2026-10-22",
          "2026-10-05",
        ],
        // 4. 兆豐 2026-10：分兩筆繳清（3000 + 2450 = 5450），無卡端入帳明細
        [
          "bill-mega-10",
          "megabank",
          "mega-card",
          "2026-10",
          5450,
          1000,
          5450,
          1,
          "2026-10-25",
          "2026-10-08",
        ],
        // 5. 兆豐 2026-09：只繳最低應繳 1000（同時有一筆 ATM 提款 -1000 不能誤判）
        [
          "bill-mega-09",
          "megabank",
          "mega-card",
          "2026-09",
          6800,
          1000,
          1000,
          0,
          "2026-09-25",
          "2026-09-08",
        ],
      ].map(
        ([
          id,
          connectorId,
          accountId,
          period,
          statementAmount,
          minimumPayment,
          paidAmount,
          isPaid,
          dueDate,
          closingDate,
        ]) =>
          db
            .prepare(
              `INSERT INTO credit_card_bills
                 (id, connector_id, account_id, source_id, billing_period, statement_amount, minimum_payment, paid_amount, is_paid, payment_due_date, statement_closing_date, currency, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'TWD', ?, ?)`,
            )
            .bind(
              id,
              connectorId,
              accountId,
              id,
              period,
              statementAmount,
              minimumPayment,
              paidAmount,
              isPaid,
              dueDate,
              closingDate,
              now,
              now,
            ),
      ),
      // 交易資料
      ...[
        // Layer 1：部分繳款（2500 不等於任何帳單），由他行富邦轉出，2 天後玉山卡端入帳
        ["partial-out", "fubon", "fubon-sav", "2026-10-12", -2500, "網際轉"],
        [
          "partial-card-in",
          "esun",
          "esun-card",
          "2026-10-14",
          2500,
          "自動轉帳扣繳",
        ],
        // Layer 1 防護：常見整數 1000 的 ATM 提款不得被卡端 +1000 誤配
        ["round-atm", "fubon", "fubon-sav", "2026-10-16", -1000, "ATM跨行提款"],
        [
          "round-card-in",
          "esun",
          "esun-card",
          "2026-10-17",
          1000,
          "他行繳款入帳",
        ],
        // Layer 2a + 互轉隔離：台企/富邦先轉 9264 到聯邦（互轉），聯邦再扣 9264 繳卡費
        [
          "xfer-to-ubot-out",
          "fubon",
          "fubon-sav",
          "2026-10-20",
          -9264,
          "跨行轉出",
        ],
        ["xfer-to-ubot-in", "ubot", "ubot-sav", "2026-10-20", 9264, "跨行轉入"],
        ["ubot-autopay", "ubot", "ubot-sav", "2026-10-28", -9264, "批次代扣"],
        // 另一個非扣款帳戶在同帳單窗內的同額一般消費，不可搶走已由聯邦扣款帳戶認領的帳單
        [
          "unrelated-9264",
          "ctbc",
          "ctbc-sav",
          "2026-10-21",
          -9264,
          "範例電器行",
        ],
        // Layer 2a：截止日後 5 天扣款且摘要無卡費關鍵字
        ["ctbc-late-pay", "ctbc", "ctbc-sav", "2026-09-30", -995, "網際轉"],
        // Layer 2b：分次繳款加總（3000 + 2450 = 5450）
        ["mega-split-1", "megabank", "mega-sav", "2026-10-15", -3000, "網際轉"],
        ["mega-split-2", "megabank", "mega-sav", "2026-10-20", -2450, "跨轉"],
        // Layer 2c：有防護的最低應繳（ATM 提款 -1000 維持計入；網際轉 -1000 排除）
        [
          "mega-min-atm",
          "megabank",
          "mega-sav",
          "2026-09-18",
          -1000,
          "ATM提款",
        ],
        ["mega-min-pay", "megabank", "mega-sav", "2026-09-24", -1000, "網際轉"],
        // Layer 3：未認領帳單跨行繳費備援（富邦轉出 8421 繳玉山帳單）
        [
          "cross-bank-esun",
          "fubon",
          "fubon-sav",
          "2026-10-19",
          -8421,
          "全國繳費網",
        ],
        // 使用者明確設為計入時，覆蓋自動繳卡費辨識
        ["user-included", "ctbc", "ctbc-sav", "2026-09-20", -1500, "中信卡"],
      ].map(([id, connectorId, accountId, day, amount, description]) =>
        db
          .prepare(
            `INSERT INTO bank_transactions
               (id, connector_id, account_id, source_id, posted_date, amount, currency, description, counterparty, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 'TWD', ?, ?, ?, ?)`,
          )
          .bind(
            id,
            connectorId,
            accountId,
            id,
            day,
            amount,
            description,
            description,
            now,
            now,
          ),
      ),
      db
        .prepare(
          `INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, created_at, updated_at)
           VALUES ('user-included', 0, ?, ?)`,
        )
        .bind(now, now),
    ]);
  }, 60_000);

  afterAll(async () => {
    await harness?.mf.dispose();
  });

  it("依卡端入帳、扣款帳戶帳單、分次加總、有防護最低應繳與跨行備援辨識繳卡費，且不誤判一般消費或 ATM 提款", async () => {
    const { transactions } = await getBankRange(db, {
      from: "2026-09-01",
      to: "2026-11-01",
    });
    const byId = new Map(transactions.map((tx) => [tx.id, tx]));

    // Layer 1：跨行部分繳款配對卡端入帳
    expect(byId.get("partial-out")).toMatchObject({
      excludedFromCalculation: true,
      classification: { categoryId: "transfer", source: "auto_transfer" },
    });
    expect(byId.get("round-atm")).toMatchObject({
      excludedFromCalculation: false,
    });

    // Layer 2a + 互轉隔離
    expect(byId.get("xfer-to-ubot-out")).toMatchObject({
      excludedFromCalculation: true,
      classification: { categoryId: "transfer", source: "auto_transfer" },
    });
    expect(byId.get("ubot-autopay")).toMatchObject({
      excludedFromCalculation: true,
      classification: { categoryId: "transfer", source: "auto_transfer" },
    });
    expect(byId.get("unrelated-9264")).toMatchObject({
      excludedFromCalculation: false,
    });

    // Layer 2a：截止日後 5 天扣款
    expect(byId.get("ctbc-late-pay")).toMatchObject({
      excludedFromCalculation: true,
      classification: { categoryId: "transfer", source: "auto_transfer" },
    });

    // Layer 2b：分次繳款加總
    expect(byId.get("mega-split-1")).toMatchObject({
      excludedFromCalculation: true,
      classification: { categoryId: "transfer", source: "auto_transfer" },
    });
    expect(byId.get("mega-split-2")).toMatchObject({
      excludedFromCalculation: true,
      classification: { categoryId: "transfer", source: "auto_transfer" },
    });

    // Layer 2c：有防護的最低應繳
    expect(byId.get("mega-min-atm")).toMatchObject({
      excludedFromCalculation: false,
    });
    expect(byId.get("mega-min-pay")).toMatchObject({
      excludedFromCalculation: true,
      classification: { categoryId: "transfer", source: "auto_transfer" },
    });

    // Layer 3：未認領帳單跨行繳費備援
    expect(byId.get("cross-bank-esun")).toMatchObject({
      excludedFromCalculation: true,
      classification: { categoryId: "transfer", source: "auto_transfer" },
    });

    // 使用者明確設為計入優先
    expect(byId.get("user-included")).toMatchObject({
      excludedFromCalculation: false,
    });
  });

  it("分頁查詢的帳單認領與跨日卡端配對結果與整月查詢一致", async () => {
    const collected = new Map<
      string,
      Awaited<ReturnType<typeof getBankPage>>["transactions"][number]
    >();
    let cursor:
      { effectiveDate: string; updatedAt: string; id: string } | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await getBankPage(db, 3, cursor);
      for (const tx of result.transactions) collected.set(tx.id, tx);
      if (!result.hasMore || !result.last) break;
      cursor = {
        effectiveDate: result.last.effectiveDate,
        updatedAt: result.last.updatedAt,
        id: result.last.id,
      };
    }

    expect(collected.get("partial-out")?.excludedFromCalculation).toBe(true);
    expect(collected.get("ubot-autopay")?.excludedFromCalculation).toBe(true);
    expect(collected.get("unrelated-9264")?.excludedFromCalculation).toBe(
      false,
    );
    expect(collected.get("mega-split-1")?.excludedFromCalculation).toBe(true);
    expect(collected.get("mega-split-2")?.excludedFromCalculation).toBe(true);
    expect(collected.get("cross-bank-esun")?.excludedFromCalculation).toBe(
      true,
    );
  });
});
