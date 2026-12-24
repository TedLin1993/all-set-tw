import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { refreshAndRecomputeAll } from "../../helpers/bank-results";
import { createTestD1 } from "../../helpers/d1";
import { isDefaultCalculationExcluded } from "../../../src/features/bank/calculation-service";
import { findAutomaticCardPaymentTransactionIds } from "../../../src/features/bank/card-payment-matching";
import {
  refreshBankResults,
  getBankPage,
  getBankRange,
  getBankTransactionsByIds,
  setPaymentAccount,
} from "../../../src/features/bank/service";

describe("信用卡繳費預設排除計算（關鍵字與結構規則）", () => {
  it.each([
    "信用卡款",
    "繳卡款",
    "繳 信用卡",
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
    "信用卡帳務管理費",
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

  it.each([
    "自扣已入帳",
    "繳款入帳",
    "自動轉帳扣繳",
    "還款",
    "PAYMENT RECEIVED",
  ])("信用卡端正數「%s」預設不計入收支", (description) => {
    expect(
      isDefaultCalculationExcluded({
        accountType: "credit",
        amount: 2500,
        description,
      }),
    ).toBe(true);
  });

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
  it("帳單與指定帳戶的扣款必須雙向唯一；重疊帳期可分別使用入帳與帳單證據", () => {
    const bill = {
      accountId: "card",
      statementAmount: 4200,
      paidAmount: 4200,
      currency: "TWD",
      from: "2026-10-01",
      to: "2026-10-27",
    };
    const debit = {
      id: "first",
      accountId: "payer",
      accountType: "savings",
      status: "posted",
      postedDate: "2026-10-17",
      amount: -4200,
      currency: "TWD",
      description: "批次代扣",
    };
    const input = {
      bills: [bill],
      paymentAccountByCardId: new Map([["card", "payer"]]),
      depositOutflows: [debit],
      cardPaymentReceipts: [],
    };
    expect(findAutomaticCardPaymentTransactionIds(input)).toEqual(
      new Set(["first"]),
    );
    expect(
      findAutomaticCardPaymentTransactionIds({
        ...input,
        depositOutflows: [debit, { ...debit, id: "second" }],
      }),
    ).toEqual(new Set());
    expect(
      findAutomaticCardPaymentTransactionIds({
        ...input,
        bills: [bill, { ...bill, from: "2026-10-15" }],
      }),
    ).toEqual(new Set());

    const secondBill = {
      ...bill,
      statementAmount: 3200,
      paidAmount: 3200,
      from: "2026-10-15",
      to: "2026-11-12",
    };
    const receipt = {
      ...debit,
      id: "receipt",
      accountType: "credit",
      accountId: "card",
      amount: 4200,
      description: "繳款入帳",
    };
    expect(
      findAutomaticCardPaymentTransactionIds({
        ...input,
        bills: [bill, secondBill],
        cardPaymentReceipts: [receipt],
        depositOutflows: [
          { ...debit, accountId: "other-payer" },
          { ...debit, id: "coincidence", postedDate: "2026-10-27" },
          {
            ...debit,
            id: "second-bill",
            postedDate: "2026-11-05",
            amount: -3200,
          },
        ],
      }),
    ).toEqual(new Set(["first", "second-bill"]));

    const partial = { ...receipt, amount: 75 };
    const partialInput = {
      ...input,
      cardPaymentReceipts: [partial],
      depositOutflows: [
        debit,
        { ...debit, id: "partial", accountId: "other-payer", amount: -75 },
      ],
    };
    expect(findAutomaticCardPaymentTransactionIds(partialInput)).toEqual(
      new Set(["partial"]),
    );
    expect(
      findAutomaticCardPaymentTransactionIds({
        ...partialInput,
        bills: [bill, secondBill],
      }),
    ).toEqual(new Set(["first", "partial"]));
  });

  it.each(["悠遊卡自動加值", "加值 EasyCard"])(
    "「%s」即使同額也不配對帳單或入帳",
    (description) => {
      const debit = {
        id: "top-up",
        accountId: "payer",
        accountType: "savings",
        status: "posted",
        postedDate: "2025-01-08",
        amount: -500,
        currency: "TWD",
        description,
      };
      const input = {
        depositOutflows: [debit],
        paymentAccountByCardId: new Map([["card", "payer"]]),
        bills: [
          {
            accountId: "card",
            statementAmount: 500,
            paidAmount: null,
            currency: "TWD",
            from: "2025-01-01",
            to: "2025-01-20",
          },
        ],
      };
      const receipt = {
        ...debit,
        id: "receipt",
        accountId: "card",
        accountType: "credit",
        amount: 500,
        description: "繳款入帳",
      };
      for (const cardPaymentReceipts of [[], [receipt]]) {
        expect
          .soft(
            findAutomaticCardPaymentTransactionIds({
              ...input,
              cardPaymentReceipts,
            }),
          )
          .toEqual(new Set());
      }
    },
  );

  it("分次付款可由各筆入帳確認；單筆扣款對應兩筆入帳時保留原分類", () => {
    const debit = {
      id: "part-1",
      accountType: "savings",
      accountId: "payer",
      amount: -10.1,
      currency: "USD",
      status: "posted",
      postedDate: "2026-10-10",
    };
    const second = { ...debit, id: "part-2", amount: -0.2 };
    const receipt = {
      ...debit,
      id: "received-1",
      accountType: "credit",
      accountId: "card",
      amount: 10.1,
      description: "繳款入帳",
    };
    const anotherReceipt = { ...receipt, id: "received-2", amount: 0.2 };
    const input = {
      depositOutflows: [debit, second],
      bills: [],
      paymentAccountByCardId: new Map<string, string>(),
    };
    expect(
      findAutomaticCardPaymentTransactionIds({
        ...input,
        cardPaymentReceipts: [receipt, anotherReceipt],
      }),
    ).toEqual(new Set(["part-1", "part-2"]));
    expect(
      findAutomaticCardPaymentTransactionIds({
        ...input,
        cardPaymentReceipts: [
          receipt,
          { ...receipt, id: "duplicate" },
          anotherReceipt,
        ],
      }),
    ).toEqual(new Set(["part-2"]));
    expect(
      findAutomaticCardPaymentTransactionIds({
        ...input,
        depositOutflows: [{ ...debit, description: "金融卡消費" }],
        cardPaymentReceipts: [receipt],
      }),
    ).toEqual(new Set());
  });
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
        // 兆豐：用來測分次繳款加總與僅有最低應繳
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
        [
          "overlap-large",
          "ctbc",
          "ctbc-card",
          "2024-12",
          4200,
          null,
          4200,
          1,
          "2025-01-28",
          "2025-01-05",
        ],
        [
          "overlap-small",
          "ctbc",
          "ctbc-card",
          "2025-01",
          3200,
          null,
          3200,
          1,
          "2025-01-15",
          "2025-01-15",
        ],
        [
          "one-day-close",
          "ubot",
          "ubot-card",
          "2025-01",
          1837,
          null,
          0,
          0,
          "2025-01-20",
          "2025-01-20",
        ],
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
          0,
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
        ["small-payment", "fubon", "fubon-sav", "2025-01-16", -3200, "網際轉"],
        ["small-receipt", "ctbc", "ctbc-card", "2025-01-17", 3200, "還款"],
        [
          "small-coincidence",
          "ctbc",
          "ctbc-sav",
          "2025-01-22",
          -3200,
          "一般支出",
        ],
        ["large-payment", "ctbc", "ctbc-sav", "2025-01-30", -4200, "批次代扣"],
        ["before-closing", "ubot", "ubot-sav", "2025-01-12", -1837, "一般支出"],
        ["manual-receipt", "esun", "esun-card", "2025-01-25", 1887, "繳款入帳"],
        [
          "manual-unrelated",
          "fubon",
          "fubon-sav",
          "2025-01-23",
          -1887,
          "網際轉",
        ],
        // 部分繳款（2500 不等於任何帳單），由他行富邦轉出，2 天後玉山卡端入帳
        ["partial-out", "fubon", "fubon-sav", "2026-10-12", -2500, "網際轉"],
        [
          "partial-card-in",
          "esun",
          "esun-card",
          "2026-10-14",
          2500,
          "自動轉帳扣繳",
        ],
        // 常見整數 1000 的 ATM 提款不得被卡端 +1000 誤配
        ["round-atm", "fubon", "fubon-sav", "2026-10-16", -1000, "ATM跨行提款"],
        [
          "round-card-in",
          "esun",
          "esun-card",
          "2026-10-17",
          1000,
          "他行繳款入帳",
        ],
        // 台企/富邦先轉 9264 到聯邦（互轉），聯邦再扣 9264 繳卡費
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
        // 截止日後 5 天扣款且摘要無卡費關鍵字
        ["ctbc-late-pay", "ctbc", "ctbc-sav", "2026-09-30", -995, "網際轉"],
        // 分次繳款加總（3000 + 2450 = 5450）
        ["mega-split-1", "megabank", "mega-sav", "2026-10-15", -3000, "網際轉"],
        ["mega-split-2", "megabank", "mega-sav", "2026-10-20", -2450, "跨轉"],
        // 僅有最低應繳（ATM 提款 -1000 維持計入；網際轉 -1000 也維持計入）
        [
          "mega-min-atm",
          "megabank",
          "mega-sav",
          "2026-09-18",
          -1000,
          "ATM提款",
        ],
        ["mega-min-pay", "megabank", "mega-sav", "2026-09-24", -1000, "網際轉"],
        // 無已知扣款帳戶的跨行支出（富邦轉出 8421 繳玉山帳單）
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
           VALUES ('user-included', 0, ?1, ?2), ('manual-receipt', 0, ?1, ?2)`,
        )
        .bind(now, now),
    ]);
  }, 60_000);

  afterAll(async () => {
    await harness?.mf.dispose();
  });

  it("只有卡端入帳或扣款帳戶的帳單能唯一對應時才自動排除", async () => {
    const { transactions } = await getBankRange(db, {
      from: "2026-09-01",
      to: "2026-11-01",
    });
    await refreshBankResults(db);
    expect(
      (await getBankRange(db, { from: "2026-09-01", to: "2026-11-01" }))
        .transactions,
    ).toEqual(transactions);
    const links = await db
      .prepare(
        "SELECT transaction_id, peer_transaction_id, bill_id FROM bank_transaction_matches WHERE match_type='card_payment'",
      )
      .all();
    expect(links.results).toContainEqual({
      transaction_id: "partial-out",
      peer_transaction_id: expect.any(String),
      bill_id: null,
    });
    expect(links.results.some((row) => row.bill_id != null)).toBe(true);
    const byId = new Map(transactions.map((tx) => [tx.id, tx]));

    // 跨行部分繳款配對卡端入帳
    expect(byId.get("partial-out")).toMatchObject({
      excludedFromCalculation: true,
      classification: { categoryId: "transfer", source: "auto_transfer" },
    });
    expect(byId.get("round-atm")).toMatchObject({
      excludedFromCalculation: false,
    });

    // 互轉先於帳單比對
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

    // 截止日後 5 天扣款
    expect(byId.get("ctbc-late-pay")).toMatchObject({
      excludedFromCalculation: true,
      classification: { categoryId: "transfer", source: "auto_transfer" },
    });

    // 缺少卡端入帳時，不以分次加總、最低應繳或其他帳戶的帳單金額推測。
    for (const id of [
      "mega-split-1",
      "mega-split-2",
      "mega-min-atm",
      "mega-min-pay",
      "cross-bank-esun",
    ]) {
      expect(byId.get(id)?.excludedFromCalculation, id).toBe(false);
    }

    // 使用者明確設為計入優先
    expect(byId.get("user-included")).toMatchObject({
      excludedFromCalculation: false,
    });
  });

  it("手動分類扣款後，卡費與互轉配對的局部重算與全量重算一致", async () => {
    await refreshBankResults(db);
    const linked = (rows: Record<string, unknown>[], id: string) =>
      rows.some((row) => row.transaction_id === id);
    const targets = ["partial-out", "xfer-to-ubot-out", "ctbc-late-pay"];
    const remove = db.prepare(
      "DELETE FROM classification_overrides WHERE id LIKE 'partial-refresh-%'",
    );
    try {
      await db.batch(
        targets.map((id) =>
          db
            .prepare(
              `INSERT INTO classification_overrides (id, target_type, target_id, category_id, created_at, updated_at)
               VALUES ('partial-refresh-' || ?1, 'bank_transaction', ?1, 'shopping', 'x', 'x')`,
            )
            .bind(id),
        ),
      );
      const changed = await refreshAndRecomputeAll(db);
      for (const id of targets)
        expect(linked(changed.partial.matches, id), id).toBe(false);
      expect(changed.partial).toEqual(changed.full);

      await remove.run();
      const restored = await refreshAndRecomputeAll(db);
      expect(linked(restored.partial.matches, "partial-out")).toBe(true);
      expect(restored.partial).toEqual(restored.full);
    } finally {
      await remove.run();
    }
  });

  it("重疊帳期依唯一金額歸屬，遵守結帳日與入帳的手動計算偏好", async () => {
    const month = await getBankRange(db, {
      from: "2025-01-01",
      to: "2025-02-01",
    });
    const byId = new Map(month.transactions.map((tx) => [tx.id, tx]));
    for (const [id, excluded] of [
      ["small-payment", true],
      ["small-coincidence", false],
      ["large-payment", true],
      ["before-closing", false],
      ["manual-receipt", false],
      ["manual-unrelated", false],
    ] as const) {
      const [single] = await getBankTransactionsByIds(db, [id]);
      for (const row of [single, byId.get(id)]) {
        expect.soft(row?.excludedFromCalculation, id).toBe(excluded);
      }
    }
    expect.soft(byId.get("small-receipt")).toMatchObject({
      excludedFromCalculation: true,
      classification: { categoryId: "transfer", source: "system_rule" },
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
    expect(collected.get("mega-split-1")?.excludedFromCalculation).toBe(false);
    expect(collected.get("mega-split-2")?.excludedFromCalculation).toBe(false);
    expect(collected.get("cross-bank-esun")?.excludedFromCalculation).toBe(
      false,
    );
  });

  it("單頁／單筆查詢對頁外互轉與鏈狀卡端入帳皆與整月一致，且信用卡帳務管理費維持手續費分類", async () => {
    const now = "2026-11-20T00:00:00Z";
    await setPaymentAccount(db, "ubot-card", null);
    await db.batch(
      [
        // 頁外的同日互轉與單邊遮罩互轉都不能認領卡端入帳。
        ["xfer-comp-a", "fubon", "fubon-sav", "2026-11-01", -2750, "網際轉"],
        ["xfer-comp-b", "ctbc", "ctbc-sav", "2026-11-05", -2750, "跨行轉出"],
        ["xfer-comp-c", "ubot", "ubot-sav", "2026-11-05", 2750, "跨行轉入"],
        [
          "xfer-comp-rcpt",
          "esun",
          "esun-card",
          "2026-11-05",
          2750,
          "自動轉帳扣繳",
        ],
        ["masked-a", "fubon", "fubon-sav", "2026-11-02", -3750, "網際轉"],
        [
          "masked-b",
          "ctbc",
          "ctbc-sav",
          "2026-11-06",
          -3750,
          "跨行轉出 803-****0442",
        ],
        ["masked-r", "esun", "esun-card", "2026-11-06", 3750, "繳款入帳"],
        // 三筆扣款競爭兩筆入帳，最後一筆與卡片同銀行。
        ["chain-a", "fubon", "fubon-sav", "2026-11-10", -2600, "網際轉"],
        ["chain-b", "fubon", "fubon-sav", "2026-11-15", -2600, "網際轉"],
        ["chain-c", "ubot", "ubot-sav", "2026-11-17", -2600, "網際轉"],
        ["chain-rcpt-1", "ubot", "ubot-card", "2026-11-14", 2600, "繳款入帳"],
        ["chain-rcpt-2", "ubot", "ubot-card", "2026-11-16", 2600, "繳款入帳"],
        // 信用卡帳務管理費應歸手續費且維持計入
        [
          "card-mgmt-fee",
          "ctbc",
          "ctbc-sav",
          "2026-11-12",
          -300,
          "信用卡帳務管理費",
        ],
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
    );

    const fullMonth = await getBankRange(db, {
      from: "2026-11-01",
      to: "2026-12-01",
    });
    const fullById = new Map(fullMonth.transactions.map((tx) => [tx.id, tx]));

    for (const [id, from, to, excluded] of [
      ["masked-a", "2026-11-02", "2026-11-03", true],
      ["xfer-comp-a", "2026-11-01", "2026-11-02", true],
      ["chain-a", "2026-11-10", "2026-11-11", false],
      ["chain-b", "2026-11-15", "2026-11-16", false],
      ["chain-c", "2026-11-17", "2026-11-18", false],
    ] as const) {
      const [single] = await getBankTransactionsByIds(db, [id]);
      const page = await getBankPage(db, 1, undefined, { from, to });
      for (const row of [fullById.get(id), single, page.transactions[0]]) {
        expect
          .soft(row)
          .toMatchObject({ id, excludedFromCalculation: excluded });
      }
    }

    expect(fullById.get("card-mgmt-fee")).toMatchObject({
      excludedFromCalculation: false,
      classification: { categoryId: "fee", source: "system_rule" },
    });
  });
});

describe("即時授權逾期未入帳自動排除計算（隔離 D1）", () => {
  let db: D1Database;
  let dispose: () => Promise<void>;

  beforeAll(async () => {
    const testDb = await createTestD1();
    db = testDb.binding;
    dispose = () => testDb.mf.dispose();
    const now = "2026-11-20T08:00:00Z";
    await db.batch([
      ...[
        ["taishin-card", "taishin", "台新銀行", "台新信用卡"],
        ["esun-card", "esun", "玉山銀行", "玉山信用卡"],
        ["sinopac-card", "sinopac", "永豐銀行", "永豐信用卡"],
        ["fubon-card", "fubon", "台北富邦銀行", "富邦信用卡"],
      ].map(([id, connectorId, institutionName, accountName]) =>
        db
          .prepare(
            `INSERT INTO bank_accounts
               (id, connector_id, source_id, institution_name, account_name, account_type, currency, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'credit', 'TWD', ?, ?)`,
          )
          .bind(id, connectorId, id, institutionName, accountName, now, now),
      ),
      // 快照基準日：台新與富邦同步至 2026-11-20；永豐停留在 2026-11-12；玉山無快照（改依最新 posted 日）
      ...[
        ["snap-taishin", "taishin", "taishin-card", "2026-11-20T08:00:00Z"],
        ["snap-sinopac", "sinopac", "sinopac-card", "2026-11-12T08:00:00Z"],
        ["snap-fubon", "fubon", "fubon-card", "2026-11-20T08:00:00Z"],
      ].map(([id, connectorId, accountId, asOfAt]) =>
        db
          .prepare(
            `INSERT INTO bank_balance_snapshots
               (id, connector_id, account_id, source_id, balance, currency, as_of_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, -1000, 'TWD', ?, ?, ?)`,
          )
          .bind(id, connectorId, accountId, id, asOfAt, now, now),
      ),
      ...[
        // 台新：11/05 距 11/20 滿 15 天（超過 14 天）→ 逾期排除
        [
          "taishin-fuel-stale",
          "taishin",
          "taishin-card",
          "pending",
          "2026-11-05T10:00:00+08:00",
          null,
          -2250,
          "台灣中油自助加油",
        ],
        // 台新：11/06 距 11/20 剛好 14 天 → 仍在等待期，維持計入
        [
          "taishin-boundary-14d",
          "taishin",
          "taishin-card",
          "pending",
          "2026-11-06T10:00:00+08:00",
          null,
          -1500,
          "範例飯店",
        ],
        // 台新：11/03 逾期但使用者明確設定恢復計入（calculation_preference = 0）
        [
          "taishin-user-included",
          "taishin",
          "taishin-card",
          "pending",
          "2026-11-03T09:00:00+08:00",
          null,
          -3000,
          "範例訂房",
        ],
        // 玉山無快照：最新 posted 在 11/25，11/10 的 pending 差 15 天 → 逾期排除
        [
          "esun-posted-latest",
          "esun",
          "esun-card",
          "posted",
          "2026-11-25",
          "2026-11-26",
          -2200,
          "範例商城 01/12",
        ],
        [
          "esun-installment-stale",
          "esun",
          "esun-card",
          "pending",
          "2026-11-10T11:00:00+08:00",
          null,
          -26400,
          "範例商城",
        ],
        // 玉山無快照：11/05 已分類的逾期 pending 與 11/20 同商家同額 posted 退款，
        // 單日／單筆查詢時也應查到該帳戶同步基準而排除逾期授權，避免隨查詢範圍改變退款歸類。
        [
          "esun-stale-purchase",
          "esun",
          "esun-card",
          "pending",
          "2026-11-05T11:00:00+08:00",
          null,
          -660,
          "範例特約商",
        ],
        [
          "esun-refund-after-stale",
          "esun",
          "esun-card",
          "posted",
          "2026-11-20",
          "2026-11-21",
          660,
          "範例特約商",
        ],
        // 永豐停更於 11/12：11/01 的 pending 距基準日只差 11 天 → 不因系統時間誤判
        [
          "sinopac-paused-sync",
          "sinopac",
          "sinopac-card",
          "pending",
          "2026-11-01T12:00:00+08:00",
          null,
          -880,
          "範例餐廳",
        ],
        // 台北富邦：未出帳已統一寫為 posted，滿 19 天仍維持計入且不標示逾期
        [
          "fubon-unbilled-posted",
          "fubon",
          "fubon-card",
          "posted",
          "2026-11-01",
          null,
          -1990,
          "範例電商",
        ],
      ].map(
        ([
          id,
          connectorId,
          accountId,
          status,
          authorizedAt,
          postedDate,
          amount,
          description,
        ]) =>
          db
            .prepare(
              `INSERT INTO bank_transactions
                 (id, connector_id, account_id, source_id, status, authorized_at, posted_date, amount, currency, description, counterparty, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'TWD', ?, ?, ?, ?)`,
            )
            .bind(
              id,
              connectorId,
              accountId,
              id,
              status,
              authorizedAt,
              postedDate,
              amount,
              description,
              description,
              now,
              now,
            ),
      ),
      db
        .prepare(
          `INSERT INTO bank_transaction_preferences
             (transaction_id, excluded_from_calculation, created_at, updated_at)
           VALUES ('taishin-user-included', 0, ?, ?)`,
        )
        .bind(now, now),
      db
        .prepare(
          `INSERT INTO classification_overrides
             (id, target_type, target_id, category_id, created_at, updated_at)
           VALUES ('override:bank_transaction:esun-stale-purchase', 'bank_transaction', 'esun-stale-purchase', 'food', ?, ?)`,
        )
        .bind(now, now),
    ]);
  });

  afterAll(async () => {
    await dispose();
  });

  it("依帳戶同步基準日排除超過 14 天的信用卡即時授權，保留使用者覆寫且不影響未出帳 posted 明細", async () => {
    const { transactions } = await getBankRange(db, {
      from: "2026-11-01",
      to: "2026-12-01",
    });
    const byId = new Map(transactions.map((tx) => [tx.id, tx]));

    expect(byId.get("taishin-fuel-stale")).toMatchObject({
      stalePending: true,
      excludedFromCalculation: true,
    });
    expect(byId.get("taishin-boundary-14d")).toMatchObject({
      excludedFromCalculation: false,
    });
    expect(byId.get("taishin-boundary-14d")?.stalePending).toBeUndefined();
    expect(byId.get("taishin-user-included")).toMatchObject({
      stalePending: true,
      excludedFromCalculation: false,
    });
    expect(byId.get("esun-installment-stale")).toMatchObject({
      stalePending: true,
      excludedFromCalculation: true,
    });
    expect(byId.get("sinopac-paused-sync")).toMatchObject({
      excludedFromCalculation: false,
    });
    expect(byId.get("sinopac-paused-sync")?.stalePending).toBeUndefined();
    expect(byId.get("fubon-unbilled-posted")).toMatchObject({
      excludedFromCalculation: false,
    });
    expect(byId.get("fubon-unbilled-posted")?.stalePending).toBeUndefined();

    // 無快照帳戶的單日與單筆查詢，退款配對對頁外逾期授權的排除結果須與整月一致。
    const singleDay = await getBankRange(db, {
      from: "2026-11-20",
      to: "2026-11-21",
    });
    const [singleById] = await getBankTransactionsByIds(db, [
      "esun-refund-after-stale",
    ]);
    for (const refundRow of [
      byId.get("esun-refund-after-stale"),
      singleDay.transactions.find((tx) => tx.id === "esun-refund-after-stale"),
      singleById,
    ]) {
      expect(refundRow?.classification?.refund).toBeUndefined();
      expect(refundRow?.classification?.source).toBe("fallback");
    }
  });

  it("migration 0081 將四家既有信用卡未配對未出帳列升級為 posted，不動已隱藏列、存款與即時授權來源", async () => {
    const now = "2026-11-20T08:00:00Z";
    await db.batch([
      db
        .prepare(
          `INSERT INTO bank_accounts
             (id, connector_id, source_id, institution_name, account_name, account_type, currency, created_at, updated_at)
           VALUES ('firstbank-sav', 'firstbank', 'bank:firstbank:1111:aaaa:TWD', '第一銀行', '活存', 'savings', 'TWD', ?, ?)`,
        )
        .bind(now, now),
      // 富邦既有 19 天前舊版 pending 未出帳列（尚未配對）
      db
        .prepare(
          `INSERT INTO bank_transactions
             (id, connector_id, account_id, source_id, status, authorized_at, amount, currency, description, counterparty, raw_payload, created_at, updated_at)
           VALUES ('mig-fubon-legacy', 'fubon', 'fubon-card', 'fubon:card:tx:v1:9876:2026-11-01:-750:1', 'pending', '2026-11-01', -750, 'TWD', '舊未出帳', '舊未出帳', '{"cardLast4":"9876"}', ?, ?)`,
        )
        .bind(now, now),
      // 富邦既有已配對隱藏的舊版 pending 列（不可升級復活）
      db
        .prepare(
          `INSERT INTO bank_transactions
             (id, connector_id, account_id, source_id, status, authorized_at, amount, currency, description, counterparty, raw_payload, matched_transaction_id, created_at, updated_at)
           VALUES ('mig-fubon-hidden', 'fubon', 'fubon-card', 'fubon:card:tx:v1:9876:2026-11-01:-1990:9', 'pending', '2026-11-01', -1990, 'TWD', '舊隱藏', '舊隱藏', '{}', 'fubon-unbilled-posted', ?, ?)`,
        )
        .bind(now, now),
      // 第一銀行存款 pending 圈存列（不可被信用卡 migration 誤改）
      db
        .prepare(
          `INSERT INTO bank_transactions
             (id, connector_id, account_id, source_id, status, authorized_at, amount, currency, description, counterparty, raw_payload, created_at, updated_at)
           VALUES ('mig-firstbank-sav-pending', 'firstbank', 'firstbank-sav', 'firstbank:dep:1', 'pending', '2026-11-01', -500, 'TWD', '存款圈存', '存款圈存', '{}', ?, ?)`,
        )
        .bind(now, now),
    ]);

    const migrationSql = readFileSync(
      resolve(process.cwd(), "migrations/0081_unify_unbilled_card_posted.sql"),
      "utf8",
    );
    await db.prepare(migrationSql).run();

    const { transactions } = await getBankRange(db, {
      from: "2026-11-01",
      to: "2026-12-01",
    });
    const byId = new Map(transactions.map((tx) => [tx.id, tx]));
    // 升級後的富邦舊未出帳列立即為 posted，不標記 stalePending、維持計入。
    expect(byId.get("mig-fubon-legacy")).toMatchObject({
      status: "posted",
      excludedFromCalculation: false,
    });
    expect(byId.get("mig-fubon-legacy")?.stalePending).toBeUndefined();
    // 已隱藏列維持隱藏不復活；存款圈存維持 pending；台新即時授權維持逾期排除。
    expect(byId.has("mig-fubon-hidden")).toBe(false);
    expect(byId.get("mig-firstbank-sav-pending")?.status).toBe("pending");
    expect(byId.get("taishin-fuel-stale")).toMatchObject({
      status: "pending",
      stalePending: true,
      excludedFromCalculation: true,
    });
  });
});
