import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestD1 } from "../../helpers/d1";
import { getBankPage, getBankRange } from "../../../src/features/bank/service";

describe("自動互轉配對（隔離 D1）", () => {
  let harness: Awaited<ReturnType<typeof createTestD1>>;
  let db: D1Database;

  beforeAll(async () => {
    harness = await createTestD1();
    db = harness.binding;
    const now = "2026-10-15T00:00:00Z";
    await db.batch([
      ...[
        ["account-a", "sinopac", "savings", "TWD", "1111", null],
        ["account-b", "taishin", "checking", "TWD", "2222", null],
        // 另一端只有帳戶（沒有交易明細），供單邊末四碼互轉備援測試。
        ["account-c-balance-only", "taishin", "savings", "TWD", "8899", "812"],
        // 同銀行外幣子帳戶，共用 account-a 的末四碼 1111，且也供同銀行換匯測試。
        ["account-a-usd", "sinopac", "savings", "USD", "1111", null],
        // 不同銀行的外幣帳戶，不得與 sinopac 配成換匯。
        ["account-b-usd", "taishin", "savings", "USD", "2222", null],
        // 貸款帳戶，末四碼不得被當成自有存款互轉對象。
        ["account-loan", "sinopac", "loan", "TWD", "7777", null],
        // 第三個台幣帳戶，供同日多筆入帳競爭同一筆扣款的分頁測試。
        ["account-d", "taishin", "savings", "TWD", "5555", null],
        // 同銀行另一個帳號的外幣帳戶，供同日同額多筆候選與換匯衝突測試。
        ["account-e-usd", "sinopac", "savings", "USD", "6666", null],
      ].map(([id, connectorId, accountType, currency, last4, bankCode]) =>
        db
          .prepare(
            `INSERT INTO bank_accounts (id, connector_id, source_id, account_type, currency, account_last4, bank_code, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            id,
            connectorId,
            id,
            accountType,
            currency,
            last4,
            bankCode,
            now,
            now,
          ),
      ),
      ...[
        // 既有：使用者規則（不計入／計入）與同額配對
        [
          "own-out",
          "sinopac",
          "account-a",
          "2026-10-05",
          null,
          -12_000,
          "TWD",
          "範例轉出",
        ],
        [
          "own-in",
          "taishin",
          "account-b",
          "2026-10-05",
          null,
          12_000,
          "TWD",
          "範例轉入",
        ],
        [
          "kept-out",
          "sinopac",
          "account-a",
          "2026-10-06",
          null,
          -3_000,
          "TWD",
          "範例代付",
        ],
        [
          "kept-in",
          "taishin",
          "account-b",
          "2026-10-06",
          null,
          3_000,
          "TWD",
          "範例收款",
        ],
        // 含手續費差額配對：跨行轉出合併 15 元手續費（-30,015 vs +30,000）
        [
          "fee-out",
          "sinopac",
          "account-a",
          "2026-10-07",
          null,
          -30_015,
          "TWD",
          "手機轉帳 · ****2222",
        ],
        [
          "fee-in",
          "taishin",
          "account-b",
          "2026-10-07",
          null,
          30_000,
          "TWD",
          "跨行轉入",
        ],
        // 無末四碼但雙邊皆具轉帳語意、差 15 元
        [
          "fee-text-out",
          "sinopac",
          "account-a",
          "2026-10-08",
          null,
          -20_015,
          "TWD",
          "跨行轉出",
        ],
        [
          "fee-text-in",
          "taishin",
          "account-b",
          "2026-10-08",
          null,
          20_000,
          "TWD",
          "跨行轉入",
        ],
        // 獨立匯費：本金精準配對排除，30 元匯費保留計入
        [
          "remit-out",
          "sinopac",
          "account-a",
          "2026-10-09",
          null,
          -100_000,
          "TWD",
          "台幣匯款",
        ],
        [
          "remit-in",
          "taishin",
          "account-b",
          "2026-10-09",
          null,
          100_000,
          "TWD",
          "匯入款項",
        ],
        [
          "remit-fee",
          "sinopac",
          "account-a",
          "2026-10-09",
          null,
          -30,
          "TWD",
          "跨行匯款手續費",
        ],
        // 防誤配：同日一般消費與入帳剛好差 15 元，不應配對
        [
          "non-transfer-spend",
          "sinopac",
          "account-a",
          "2026-10-10",
          null,
          -1_015,
          "TWD",
          "範例餐飲消費",
        ],
        [
          "non-transfer-income",
          "taishin",
          "account-b",
          "2026-10-10",
          null,
          1_000,
          "TWD",
          "範例零星收入",
        ],
        // 防誤配：轉入大於轉出（方向相反），不應配對
        [
          "reverse-fee-out",
          "sinopac",
          "account-a",
          "2026-10-11",
          null,
          -10_000,
          "TWD",
          "跨行轉出",
        ],
        [
          "reverse-fee-in",
          "taishin",
          "account-b",
          "2026-10-11",
          null,
          10_015,
          "TWD",
          "跨行轉入",
        ],
        // 精準等額優先於手續費差額：+50,000 應配給 -50,000，不可被 -50,015 搶走
        [
          "priority-exact-out",
          "sinopac",
          "account-a",
          "2026-10-12",
          null,
          -50_000,
          "TWD",
          "跨行轉出",
        ],
        [
          "priority-exact-in",
          "taishin",
          "account-b",
          "2026-10-12",
          null,
          50_000,
          "TWD",
          "跨行轉入",
        ],
        [
          "priority-fee-leftover",
          "sinopac",
          "account-a",
          "2026-10-12",
          null,
          -50_015,
          "TWD",
          "跨行轉出",
        ],
        // 同銀行跨幣別換匯（同分鐘且雙邊皆有外幣字樣，無換匯字樣也能配對）
        [
          "fx-minute-twd",
          "sinopac",
          "account-a",
          "2026-10-13",
          "2026-10-13T13:51:05+08:00",
          -10_000,
          "TWD",
          "外幣扣帳",
        ],
        [
          "fx-minute-usd",
          "sinopac",
          "account-a-usd",
          "2026-10-13",
          "2026-10-13T13:51:12+08:00",
          314.42,
          "USD",
          "外幣入帳",
        ],
        // 同銀行跨幣別換匯（僅日期但摘要含換匯）
        [
          "fx-text-twd",
          "sinopac",
          "account-a",
          "2026-10-14",
          null,
          -6_400,
          "TWD",
          "網銀結購外幣",
        ],
        [
          "fx-text-usd",
          "sinopac",
          "account-a-usd",
          "2026-10-14",
          null,
          200,
          "USD",
          "換匯存入",
        ],
        // 防誤配：不同銀行同分鐘異幣別、或同銀行利息不配成換匯
        [
          "fx-cross-bank-twd",
          "sinopac",
          "account-a",
          "2026-10-15",
          "2026-10-15T10:00:00+08:00",
          -5_000,
          "TWD",
          "外幣扣帳",
        ],
        [
          "fx-cross-bank-usd",
          "taishin",
          "account-b-usd",
          "2026-10-15",
          "2026-10-15T10:00:05+08:00",
          150,
          "USD",
          "外幣入帳",
        ],
        [
          "fx-interest-twd",
          "sinopac",
          "account-a",
          "2026-10-16",
          "2026-10-16T09:00:00+08:00",
          -2_000,
          "TWD",
          "範例消費",
        ],
        [
          "fx-interest-usd",
          "sinopac",
          "account-a-usd",
          "2026-10-16",
          "2026-10-16T09:00:05+08:00",
          5.5,
          "USD",
          "外幣存款利息",
        ],
        // 單邊末四碼備援：對到只有餘額沒有明細的帳戶 8899（支援 **** 與 ••••）
        [
          "masked-own-transfer",
          "sinopac",
          "account-a",
          "2026-10-17",
          null,
          -25_000,
          "TWD",
          "手機轉帳 · ****8899",
        ],
        [
          "masked-dot-transfer",
          "sinopac",
          "account-a",
          "2026-10-18",
          null,
          -15_000,
          "TWD",
          "行動跨轉 · ••••8899",
        ],
        // 單邊末四碼防誤判：印到本帳戶自己的 1111、印到貸款帳戶 7777、手續費、或使用者明確計入
        [
          "masked-self-last4",
          "sinopac",
          "account-a",
          "2026-10-19",
          null,
          -8_000,
          "TWD",
          "手機轉帳 · ****1111",
        ],
        [
          "masked-loan-repay",
          "sinopac",
          "account-a",
          "2026-10-20",
          null,
          -18_000,
          "TWD",
          "不限還款 · ****7777",
        ],
        [
          "masked-fee-row",
          "sinopac",
          "account-a",
          "2026-10-21",
          null,
          -15,
          "TWD",
          "跨行轉帳手續費 · ****8899",
        ],
        [
          "masked-force-include",
          "sinopac",
          "account-a",
          "2026-10-22",
          null,
          -9_000,
          "TWD",
          "手機轉帳 · ****8899",
        ],
        // 防誤配：同銀行同分鐘異幣別，但兩筆都只是一般收支
        [
          "fx-time-only-twd",
          "sinopac",
          "account-a",
          "2026-10-23",
          "2026-10-23T10:00:00+08:00",
          -500,
          "TWD",
          "範例超商消費",
        ],
        [
          "fx-time-only-usd",
          "sinopac",
          "account-a-usd",
          "2026-10-23",
          "2026-10-23T10:00:07+08:00",
          1_000,
          "USD",
          "範例貨款",
        ],
        // 同日兩筆入帳競爭同一筆扣款：差額 10 元的 +1,005 優先於差額 15 元的 +1,000
        [
          "compete-out",
          "sinopac",
          "account-a",
          "2026-10-24",
          null,
          -1_015,
          "TWD",
          "跨行轉出",
        ],
        [
          "compete-in-far",
          "taishin",
          "account-b",
          "2026-10-24",
          null,
          1_000,
          "TWD",
          "跨行轉入",
        ],
        [
          "compete-in-near",
          "taishin",
          "account-d",
          "2026-10-24",
          null,
          1_005,
          "TWD",
          "跨行轉入",
        ],
        // 防誤配：兩邊摘要的遮罩帳號都不是對方帳戶
        [
          "conflict-out",
          "sinopac",
          "account-a",
          "2026-10-25",
          null,
          -1_015,
          "TWD",
          "跨行轉出 ****3333",
        ],
        [
          "conflict-in",
          "taishin",
          "account-b",
          "2026-10-25",
          null,
          1_000,
          "TWD",
          "跨行轉入 ****4444",
        ],
        // 防誤配：同額但兩邊摘要的遮罩帳號都不是對方帳戶（轉給他人、從未串接帳戶轉入）
        [
          "conflict-exact-out",
          "sinopac",
          "account-a",
          "2026-10-30",
          "2026-10-30T13:46:00+08:00",
          -10_000,
          "TWD",
          "手機轉帳 · ****1212",
        ],
        [
          "conflict-exact-in",
          "taishin",
          "account-b",
          "2026-10-30",
          "2026-10-30T14:40:00+08:00",
          10_000,
          "TWD",
          "CD轉入 · ATM ****3434",
        ],
        // 防誤配：獨立列帳的匯費不與小額轉入配對
        [
          "remit-fee-only",
          "sinopac",
          "account-a",
          "2026-10-26",
          null,
          -30,
          "TWD",
          "跨行匯費",
        ],
        [
          "small-in",
          "taishin",
          "account-b",
          "2026-10-26",
          null,
          20,
          "TWD",
          "跨行轉入",
        ],
        // 單邊末四碼備援：摘要帶銀行代碼時須與帳戶的銀行代碼相符
        [
          "masked-bank-match",
          "sinopac",
          "account-a",
          "2026-10-27",
          null,
          -7_000,
          "TWD",
          "手機轉帳 · 812-****8899",
        ],
        [
          "masked-bank-mismatch",
          "sinopac",
          "account-a",
          "2026-10-27",
          null,
          -6_000,
          "TWD",
          "手機轉帳 · 822-****8899",
        ],
        // 同日同額兩筆扣款：id 較小的換匯台幣端不可搶走摘要互指的互轉，
        // 同分鐘轉給他人的款項也不可被當成換匯另一端。
        [
          "pick-fx-twd",
          "sinopac",
          "account-a",
          "2026-10-28",
          "2026-10-28T13:32:10+08:00",
          -5_000,
          "TWD",
          "手機換匯 · ****6666(USD)",
        ],
        [
          "pick-fx-usd",
          "sinopac",
          "account-e-usd",
          "2026-10-28",
          "2026-10-28T13:32:10+08:00",
          157.21,
          "USD",
          "手機換匯 · ****1111(TWD)",
        ],
        [
          "pick-family-out",
          "sinopac",
          "account-a",
          "2026-10-28",
          "2026-10-28T13:32:40+08:00",
          -3_000,
          "TWD",
          "手機轉帳 · ****9090",
        ],
        [
          "pick-transfer-out",
          "sinopac",
          "account-a",
          "2026-10-28",
          "2026-10-28T13:51:00+08:00",
          -5_000,
          "TWD",
          "手機轉帳 · ****5555",
        ],
        [
          "pick-transfer-in",
          "taishin",
          "account-d",
          "2026-10-28",
          "2026-10-28T13:51:00+08:00",
          5_000,
          "TWD",
          "手機轉帳 · ****1111",
        ],
        // 換匯另一端已不在候選時，同分鐘轉給他人的款項不得遞補成換匯。
        [
          "orphan-fx-usd",
          "sinopac",
          "account-e-usd",
          "2026-10-29",
          "2026-10-29T10:00:05+08:00",
          100,
          "USD",
          "手機換匯 · ****1111(TWD)",
        ],
        [
          "orphan-family-out",
          "sinopac",
          "account-a",
          "2026-10-29",
          "2026-10-29T10:00:00+08:00",
          -3_000,
          "TWD",
          "手機轉帳 · ****9090",
        ],
      ].map(
        ([
          id,
          connectorId,
          accountId,
          day,
          authorizedAt,
          amount,
          currency,
          description,
        ]) =>
          db
            .prepare(
              `INSERT INTO bank_transactions (id, connector_id, account_id, source_id, posted_date, authorized_at, amount, currency, description, counterparty, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              id,
              connectorId,
              accountId,
              id,
              day,
              authorizedAt,
              amount,
              currency,
              description,
              description,
              now,
              now,
            ),
      ),
      ...[
        ["user:own-transfer", "帳戶互轉"],
        ["user:counted", "範例分類"],
      ].map(([id, label], index) =>
        db
          .prepare(
            `INSERT INTO classification_categories (id, label, sort_order, is_system, created_at, updated_at)
             VALUES (?, ?, ?, 0, ?, ?)`,
          )
          .bind(id, label, 100 + index, now, now),
      ),
      ...[
        ["rule-own-transfer", "user:own-transfer", "範例轉出", 1],
        ["rule-counted", "user:counted", "範例代付", 0],
      ].map(([id, categoryId, pattern, excluded]) =>
        db
          .prepare(
            `INSERT INTO classification_rules (id, category_id, target_type, field, operator, pattern, priority, enabled, is_system, source, excluded_from_calculation, created_at, updated_at)
             VALUES (?, ?, 'bank_transaction', 'description', 'contains', ?, 200, 1, 0, 'user', ?, ?, ?)`,
          )
          .bind(id, categoryId, pattern, excluded, now, now),
      ),
      // 只寫備註的偏好沒有計算選擇，不得像「手動計入」一樣擋下互轉配對。
      db
        .prepare(
          `INSERT INTO bank_transaction_preferences (transaction_id, note, created_at, updated_at)
           VALUES ('own-in', '範例備註', ?, ?)`,
        )
        .bind(now, now),
      // 使用者明確設為計入統計，必須優先於單邊末四碼互轉備援。
      db
        .prepare(
          `INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, created_at, updated_at)
           VALUES ('masked-force-include', 0, ?, ?)`,
        )
        .bind(now, now),
    ]);
  }, 60_000);

  afterAll(async () => {
    await harness?.mf.dispose();
  });

  async function loadById() {
    const { transactions } = await getBankRange(db, {
      from: "2026-10-01",
      to: "2026-11-01",
    });
    return new Map(
      transactions.map((transaction) => [transaction.id, transaction]),
    );
  }

  async function loadAllPages(range: { from: string; to: string }) {
    const rows: Awaited<ReturnType<typeof getBankPage>>["transactions"] = [];
    let cursor: Parameters<typeof getBankPage>[2];
    for (;;) {
      const page = await getBankPage(db, 1, cursor, range);
      rows.push(...page.transactions);
      if (!page.hasMore || !page.last) return rows;
      cursor = {
        effectiveDate: page.last.effectiveDate,
        updatedAt: page.last.updatedAt,
        id: page.last.id,
      };
    }
  }

  it("不計入統計的使用者規則命中的一邊仍可當配對對象，另一邊被認成帳戶互轉", async () => {
    const byId = await loadById();

    expect(byId.get("own-in")).toMatchObject({
      excludedFromCalculation: true,
      note: "範例備註",
      classification: { source: "auto_transfer" },
    });
    expect(byId.get("own-out")).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "user_rule", label: "帳戶互轉" },
    });
  });

  it("仍計入統計的使用者規則不當配對對象，對方維持原本分類與計算", async () => {
    const byId = await loadById();

    expect(byId.get("kept-in")).toMatchObject({
      excludedFromCalculation: false,
      classification: { source: "fallback" },
    });
    expect(byId.get("kept-out")).toMatchObject({
      excludedFromCalculation: false,
      classification: { source: "user_rule", label: "範例分類" },
    });
  });

  it("台幣跨行轉帳合併手續費時仍配對排除，獨立匯費則保留計入", async () => {
    const byId = await loadById();

    expect(byId.get("fee-out")).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "auto_transfer", categoryId: "transfer" },
    });
    expect(byId.get("fee-in")).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "auto_transfer", categoryId: "transfer" },
    });
    expect(byId.get("fee-text-out")).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "auto_transfer" },
    });
    expect(byId.get("fee-text-in")).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "auto_transfer" },
    });
    expect(byId.get("remit-out")).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "auto_transfer" },
    });
    expect(byId.get("remit-in")).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "auto_transfer" },
    });
    expect(byId.get("remit-fee")?.excludedFromCalculation).toBe(false);
    expect(byId.get("remit-fee")?.classification?.source).not.toBe(
      "auto_transfer",
    );
  });

  it("同日非轉帳消費、反向差額不誤配，且精準等額優先於手續費差額", async () => {
    const byId = await loadById();

    expect(byId.get("non-transfer-spend")?.excludedFromCalculation).toBe(false);
    expect(byId.get("non-transfer-income")?.excludedFromCalculation).toBe(
      false,
    );
    expect(byId.get("reverse-fee-out")?.excludedFromCalculation).toBe(false);
    expect(byId.get("reverse-fee-in")?.excludedFromCalculation).toBe(false);

    expect(byId.get("priority-exact-out")).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "auto_transfer" },
    });
    expect(byId.get("priority-exact-in")).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "auto_transfer" },
    });
    expect(byId.get("priority-fee-leftover")?.excludedFromCalculation).toBe(
      false,
    );
  });

  it("分頁切開含手續費差額的兩筆交易時仍維持與整月一致的配對結果", async () => {
    const firstPage = await getBankPage(db, 1, undefined, {
      from: "2026-10-07",
      to: "2026-10-08",
    });
    expect(firstPage.transactions).toHaveLength(1);
    expect(firstPage.transactions[0]).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "auto_transfer" },
    });

    // 2026-10-12 逐頁讀取時，-50,015 不可搶走應與 -50,000 精準配對的 +50,000。
    const page1 = await getBankPage(db, 1, undefined, {
      from: "2026-10-12",
      to: "2026-10-13",
    });
    const page2 = await getBankPage(
      db,
      1,
      page1.last
        ? {
            effectiveDate: page1.last.effectiveDate,
            updatedAt: page1.last.updatedAt,
            id: page1.last.id,
          }
        : undefined,
      { from: "2026-10-12", to: "2026-10-13" },
    );
    const page3 = await getBankPage(
      db,
      1,
      page2.last
        ? {
            effectiveDate: page2.last.effectiveDate,
            updatedAt: page2.last.updatedAt,
            id: page2.last.id,
          }
        : undefined,
      { from: "2026-10-12", to: "2026-10-13" },
    );
    const pagedById = new Map(
      [...page1.transactions, ...page2.transactions, ...page3.transactions].map(
        (t) => [t.id, t],
      ),
    );
    expect(pagedById.get("priority-exact-out")?.excludedFromCalculation).toBe(
      true,
    );
    expect(pagedById.get("priority-exact-in")?.excludedFromCalculation).toBe(
      true,
    );
    expect(
      pagedById.get("priority-fee-leftover")?.excludedFromCalculation,
    ).toBe(false);
  });

  it("同銀行跨幣別換匯（同分鐘或含換匯字樣）自動配對排除，跨銀行與利息不誤配", async () => {
    const byId = await loadById();

    expect(byId.get("fx-minute-twd")).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "auto_transfer", categoryId: "transfer" },
    });
    expect(byId.get("fx-minute-usd")).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "auto_transfer", categoryId: "transfer" },
    });
    expect(byId.get("fx-text-twd")).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "auto_transfer" },
    });
    expect(byId.get("fx-text-usd")).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "auto_transfer" },
    });
    expect(byId.get("fx-cross-bank-twd")?.excludedFromCalculation).toBe(false);
    expect(byId.get("fx-cross-bank-usd")?.excludedFromCalculation).toBe(false);
    expect(byId.get("fx-interest-twd")?.excludedFromCalculation).toBe(false);
    expect(byId.get("fx-interest-usd")?.excludedFromCalculation).toBe(false);
    expect(byId.get("fx-time-only-twd")?.excludedFromCalculation).toBe(false);
    expect(byId.get("fx-time-only-usd")?.excludedFromCalculation).toBe(false);
  });

  it("同日同額多筆扣款優先配給摘要互指的互轉，換匯不改抓轉給他人的款項", async () => {
    const byId = await loadById();

    for (const id of [
      "pick-transfer-out",
      "pick-transfer-in",
      "pick-fx-twd",
      "pick-fx-usd",
    ])
      expect(byId.get(id)).toMatchObject({
        excludedFromCalculation: true,
        classification: { source: "auto_transfer" },
      });
    for (const id of ["pick-family-out", "orphan-fx-usd", "orphan-family-out"])
      expect(byId.get(id)?.excludedFromCalculation).toBe(false);
  });

  it("同日多筆入帳競爭同一筆扣款時，逐頁讀取與整月的配對結果一致", async () => {
    const byId = await loadById();
    expect(byId.get("compete-out")?.excludedFromCalculation).toBe(true);
    expect(byId.get("compete-in-near")?.excludedFromCalculation).toBe(true);
    expect(byId.get("compete-in-far")?.excludedFromCalculation).toBe(false);

    const paged = await loadAllPages({ from: "2026-10-24", to: "2026-10-25" });
    expect(paged).toHaveLength(3);
    for (const transaction of paged)
      expect(transaction.excludedFromCalculation).toBe(
        byId.get(transaction.id)?.excludedFromCalculation,
      );
  });

  it("遮罩帳號指向別的帳戶時即使同額也不配對，獨立匯費不以手續費差額配對", async () => {
    const byId = await loadById();
    for (const id of [
      "conflict-out",
      "conflict-in",
      "conflict-exact-out",
      "conflict-exact-in",
      "remit-fee-only",
      "small-in",
    ])
      expect(byId.get(id)?.excludedFromCalculation).toBe(false);
  });

  it("單邊末四碼備援可排除轉給自己其他存款帳戶的交易，並排除本帳戶、貸款、手續費與手動計入", async () => {
    const byId = await loadById();

    expect(byId.get("masked-own-transfer")).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "auto_transfer", categoryId: "transfer" },
    });
    expect(byId.get("masked-dot-transfer")).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "auto_transfer", categoryId: "transfer" },
    });
    expect(byId.get("masked-self-last4")?.excludedFromCalculation).toBe(false);
    expect(byId.get("masked-loan-repay")?.excludedFromCalculation).toBe(false);
    expect(byId.get("masked-fee-row")?.excludedFromCalculation).toBe(false);
    expect(byId.get("masked-fee-row")?.classification?.source).not.toBe(
      "auto_transfer",
    );
    expect(byId.get("masked-force-include")?.excludedFromCalculation).toBe(
      false,
    );
    expect(byId.get("masked-bank-match")).toMatchObject({
      excludedFromCalculation: true,
      classification: { source: "auto_transfer" },
    });
    expect(byId.get("masked-bank-mismatch")?.excludedFromCalculation).toBe(
      false,
    );
  });
});
