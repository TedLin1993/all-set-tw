import { activityDateKey } from "@taiwan-fin-hub/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestD1 } from "../../helpers/d1";
import {
  analyzeActivities,
  analysisSchema,
} from "../../../src/features/mcp/analysis";
import { activityRoutes } from "../../../src/features/activity/route";
import {
  linkInvoiceToTransaction,
  MappingDateMismatchError,
} from "../../../src/features/activity/service";
import { searchActivity } from "../../../src/features/activity/search-service";
import { getBankTransactionsByIds } from "../../../src/features/bank/service";
import { getInvoicesByIds } from "../../../src/features/invoices/service";
import {
  getCashFlow,
  getMonthlyCashFlow,
  searchActivities,
} from "../../../src/features/mcp/service";

describe("跨日手動配對的發票（隔離 D1）", () => {
  let harness: Awaited<ReturnType<typeof createTestD1>>;
  let db: D1Database;

  beforeAll(async () => {
    harness = await createTestD1();
    db = harness.binding;
    const stamp = "2026-10-15T00:00:00Z";
    await db.batch([
      db
        .prepare(
          `INSERT INTO bank_accounts (id, connector_id, source_id, account_type, currency, created_at, updated_at)
           VALUES ('deposit-1', 'esun', 'deposit-1', 'savings', 'TWD', ?, ?)`,
        )
        .bind(stamp, stamp),
      ...[
        ["delayed-debit", -500],
        ["different-amount", -480],
      ].map(([id, amount]) =>
        db
          .prepare(
            `INSERT INTO bank_transactions (id, connector_id, account_id, source_id, posted_date, amount, currency, description, counterparty, created_at, updated_at)
             VALUES (?, 'esun', 'deposit-1', ?, '2026-10-14', ?, 'TWD', '範例扣款', '範例扣款', ?, ?)`,
          )
          .bind(id, id, amount, stamp, stamp),
      ),
      db
        .prepare(
          `INSERT INTO invoices (id, connector_id, source_id, invoice_number, invoice_date, seller_name, amount, created_at, updated_at)
           VALUES ('invoice-1', 'einvoice', 'invoice-1', 'AB00000001', '2026-08-31T02:30:00.000Z', '範例商店', 500, ?, ?)`,
        )
        .bind(stamp, stamp),
      ...[
        ["line-1", 1, "範例補充包 A", 2, 120, 200],
        ["line-2", 2, "範例補充包 B", null, null, 150],
        ["line-3", 3, "其他商品", 1, 150, 150],
      ].map(([id, number, description, quantity, price, amount]) =>
        db
          .prepare(
            `INSERT INTO invoice_line_items
          (id, invoice_id, connector_id, invoice_source_id, source_id, line_number, description, quantity, unit_price, amount, created_at, updated_at)
          VALUES (?, 'invoice-1', 'einvoice', 'invoice-1', ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            id,
            id,
            number,
            description,
            quantity,
            price,
            amount,
            stamp,
            stamp,
          ),
      ),
    ]);
    // 發票日後第 44 天：不同金額拒絕，同額可配對。
    await expect(
      linkInvoiceToTransaction(db, "invoice-1", "different-amount"),
    ).rejects.toBeInstanceOf(MappingDateMismatchError);
    await linkInvoiceToTransaction(db, "invoice-1", "delayed-debit");
  }, 60_000);

  afterAll(async () => {
    await harness?.mf.dispose();
  });

  it("儲存規則後其他日期只計刷卡實付，移除規則保留手動配對", async () => {
    const stamp = "2026-11-03";
    await db
      .prepare(
        "INSERT INTO bank_accounts (id, connector_id, source_id, account_type, currency, created_at, updated_at) VALUES ('card', 'esun', 'card', 'credit', 'TWD', ?, ?)",
      )
      .bind(stamp, stamp)
      .run();
    for (const day of ["2026-11-01", "2026-11-02"]) {
      await db.batch([
        db
          .prepare(
            "INSERT INTO invoices (id, connector_id, source_id, invoice_date, seller_name, amount, created_at, updated_at) VALUES (?, 'einvoice', ?, ?, '虛構服務商', 30, ?, ?)",
          )
          .bind(day, day, day, stamp, stamp),
        db
          .prepare(
            "INSERT INTO bank_transactions (id, connector_id, account_id, source_id, posted_date, amount, currency, description, created_at, updated_at) VALUES (?, 'esun', 'card', ?, ?, -200, 'TWD', ?, ?, ?)",
          )
          .bind(day, day, day, `測試平台－${day}`, stamp, stamp),
      ]);
    }
    const request = (path: string, init?: RequestInit) =>
      activityRoutes.request(`/activity/${path}`, init, { DB: db });
    const save = (summaryPrefix: string) =>
      request("invoice-mappings/2026-11-01", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transactionId: "2026-11-01", summaryPrefix }),
      });
    const expense = async () =>
      (await getMonthlyCashFlow(db, "2026-11")).expense;
    expect((await save("無關摘要")).status).toBe(400);
    expect(await expense()).toBe(460);
    expect((await save("測試平台－")).status).toBe(200);
    expect((await save("測試平台－")).status).toBe(200);
    const rules = (await (await request("invoice-matching-rules")).json()) as {
      id: string;
    }[];
    expect(rules).toHaveLength(1);
    expect(await expense()).toBe(400);
    expect(
      (await searchActivity(db, { q: "虛構服務商" })).items.map(
        (item) => item.source,
      ),
    ).toEqual(["card", "card"]);
    expect(
      (
        await request(`invoice-matching-rules/${rules[0]!.id}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(200);
    expect(await expense()).toBe(430);
  });

  it("晚開的發票跨月自動配對，收支、分析與搜尋都只在刷卡日期呈現一次", async () => {
    const stamp = "2026-07-02";
    await db.batch([
      db
        .prepare(
          "INSERT INTO bank_accounts (id, connector_id, source_id, account_type, currency, created_at, updated_at) VALUES ('shop-card', 'esun', 'shop-card', 'credit', 'TWD', ?, ?)",
        )
        .bind(stamp, stamp),
      db
        .prepare(
          "INSERT INTO bank_transactions (id, connector_id, account_id, source_id, posted_date, amount, currency, description, created_at, updated_at) VALUES ('shop-tx', 'esun', 'shop-card', 'shop-tx', '2026-06-30', -700, 'TWD', '網購刷卡', ?, ?)",
        )
        .bind(stamp, stamp),
      db
        .prepare(
          "INSERT INTO invoices (id, connector_id, source_id, invoice_date, seller_name, amount, created_at, updated_at) VALUES ('shop-invoice', 'einvoice', 'shop-invoice', '2026-07-01T10:00:00+08:00', '虛構購物網', 700, ?, ?)",
        )
        .bind(stamp, stamp),
    ]);
    try {
      expect((await getMonthlyCashFlow(db, "2026-06")).expense).toBe(700);
      expect((await getMonthlyCashFlow(db, "2026-07")).expense).toBe(0);
      const july = analysisSchema.parse({
        from: "2026-07-01",
        to: "2026-07-31",
        flow: "expense",
        groupBy: ["month"],
      });
      expect((await analyzeActivities(db, july)).groups).toEqual([]);
      for (const q of ["虛構購物網", "網購刷卡"])
        expect(
          (await searchActivity(db, { q })).items.map((item) => [
            activityDateKey(item),
            item.transactionId,
            item.invoiceId,
          ]),
        ).toEqual([["2026-06-30", "shop-tx", "shop-invoice"]]);
      expect(
        (await searchActivity(db, { q: "虛構購物網", from: "2026-07-01" }))
          .items,
      ).toEqual([]);
    } finally {
      await db.batch([
        db.prepare("DELETE FROM invoices WHERE id = 'shop-invoice'"),
        db.prepare("DELETE FROM bank_transactions WHERE id = 'shop-tx'"),
        db.prepare("DELETE FROM bank_accounts WHERE id = 'shop-card'"),
      ]);
    }
  });

  it("扣款月份的配對決定包含較早發票的手動配對，避免交易被再配給其他發票", async () => {
    const response = await activityRoutes.request(
      "/activity/invoice-mappings?month=2026-10",
      undefined,
      { DB: db },
    );
    expect(await response.json()).toContainEqual(
      expect.objectContaining({
        invoiceId: "invoice-1",
        transactionId: "delayed-debit",
        decision: "linked",
      }),
    );
  });

  it("空日期不會遮蔽較早的有效發票月份", async () => {
    await db
      .prepare(
        `INSERT INTO invoices (id, connector_id, source_id, invoice_date, seller_name, amount, created_at, updated_at)
      VALUES ('blank', 'einvoice', 'blank', '', '測試', 1, '2025-01-01', '2025-01-01'),
             ('early', 'einvoice', 'early', '2025-01-01', '測試', 1, '2025-01-01', '2025-01-01')`,
      )
      .run();
    try {
      const bounds = await activityRoutes.request(
        "/activity/bounds",
        undefined,
        { DB: db },
      );
      expect(await bounds.json()).toEqual({ earliestMonth: "2025-01" });
    } finally {
      await db
        .prepare("DELETE FROM invoices WHERE id IN ('blank', 'early')")
        .run();
    }
  });

  it("月收支只在扣款月份計入一次", async () => {
    const bounds = await activityRoutes.request("/activity/bounds", undefined, {
      DB: db,
    });
    expect(await bounds.json()).toEqual({ earliestMonth: "2026-10" });
    expect((await getMonthlyCashFlow(db, "2026-08")).expense).toBe(0);
    expect((await getMonthlyCashFlow(db, "2026-10")).expense).toBe(980);
  });

  it("MCP 跨月收支與單月逐一查詢的結果相同", async () => {
    const range = await getCashFlow(db, { from: "2026-08", to: "2026-10" });
    if (!("months" in range)) throw new Error("expected months");
    expect(range.months.map(({ month, expense }) => [month, expense])).toEqual([
      ["2026-08", 0],
      ["2026-09", 0],
      ["2026-10", 980],
    ]);
    const { currency: _currency, ...october } = await getMonthlyCashFlow(
      db,
      "2026-10",
    );
    expect(range.months[2]).toEqual(october);
  });

  it("分析跨月配對只計扣款一次，搜尋品項時仍採用實付金額", async () => {
    const input = analysisSchema.parse({
      from: "2026-08-01",
      to: "2026-10-31",
      flow: "expense",
      groupBy: ["month"],
    });
    expect((await analyzeActivities(db, input)).groups).toEqual([
      {
        group: { month: "2026-10" },
        count: 2,
        sum: 980,
        min: 480,
        max: 500,
        average: 490,
      },
    ]);
    expect(
      (
        await analyzeActivities(db, {
          ...input,
          from: "2026-10-01",
          query: "範例補充包",
          groupBy: ["merchant", "source"],
          metrics: ["sum", "count"],
        })
      ).groups,
    ).toEqual([
      { group: { merchant: "範例商店", source: "bank" }, count: 1, sum: 500 },
    ]);
    expect(
      analysisSchema.safeParse({ ...input, from: "2025-10-01" }).success,
    ).toBe(false);
  });

  it("MCP 省略關鍵字時列出日期範圍內的活動，並可依分類名稱篩選", async () => {
    const dates = { from: "2026-10-01", to: "2026-10-31" };
    const all = await searchActivities(db, {
      ...dates,
      cashFlowInclusion: "all",
    });
    expect(
      all.items.map((item) => item.amount ?? 0).sort((a, b) => a - b),
    ).toEqual([-500, -480]);

    const exact = await searchActivities(db, {
      ...dates,
      minAmount: 500,
      maxAmount: 500,
      cashFlowInclusion: "included",
    });
    expect(exact.items).toEqual([
      expect.objectContaining({
        amount: -500,
        transactionId: "delayed-debit",
        hasMatchedInvoice: true,
      }),
    ]);
    expect(
      (await searchActivities(db, { ...dates, cashFlowInclusion: "excluded" }))
        .items,
    ).toEqual([]);
    const request = (query: string) =>
      activityRoutes.request("/activity/search?" + query, undefined, {
        DB: db,
      });
    expect((await request("")).status).toBe(400);
    expect(await (await request("recurringOnly=1")).json()).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ transactionId: "delayed-debit" }),
      ]),
    });
    expect(
      await (
        await request("recurringOnly=1&minAmount=500&maxAmount=500")
      ).json(),
    ).toMatchObject({ items: [{ transactionId: "delayed-debit" }] });
    const response = await request(
      "maxAmount=480&from=2026-10-01&to=2026-10-31",
    );
    expect(await response.json()).toMatchObject({
      items: [{ transactionId: "different-amount" }],
    });
    expect((await request("minAmount=501&maxAmount=500")).status).toBe(400);
    expect((await request("minAmount=-1")).status).toBe(400);

    const category = all.items[0]!.category;
    const filtered = await searchActivities(db, { ...dates, category });
    expect(filtered.items.length).toBeGreaterThan(0);
    expect(filtered.items.every((item) => item.category === category)).toBe(
      true,
    );
    expect(
      (await searchActivities(db, { ...dates, category: "不存在的分類" }))
        .items,
    ).toEqual([]);
    expect(
      (await searchActivities(db, { from: "2026-09-01", to: "2026-09-30" }))
        .items,
    ).toEqual([]);
  });

  it("補讀另一端時，超過 D1 綁定參數上限的 ID 數量仍可查詢", async () => {
    const missing = Array.from(
      { length: 150 },
      (_, index) => `missing-${index}`,
    );
    const transactions = await getBankTransactionsByIds(db, [
      ...missing,
      "delayed-debit",
    ]);
    const invoices = await getInvoicesByIds(db, [...missing, "invoice-1"]);
    expect(transactions.map(({ id }) => id)).toEqual(["delayed-debit"]);
    expect(invoices.map(({ id }) => id)).toEqual(["invoice-1"]);
  });

  it("以發票或交易名稱搜尋，都只在扣款日期顯示一筆已配對活動", async () => {
    const linked = (
      items: Awaited<ReturnType<typeof searchActivity>>["items"],
    ) =>
      items.map((item) => ({
        day: activityDateKey(item),
        transactionId: item.transactionId,
        invoiceId: item.invoiceId,
      }));
    const expected = {
      day: "2026-10-14",
      transactionId: "delayed-debit",
      invoiceId: "invoice-1",
    };

    const byProduct = await searchActivity(db, {
      q: "補充包",
      from: "2026-10-01",
    });
    expect(linked(byProduct.items)).toEqual([expected]);
    expect(byProduct.items[0]?.matchedInvoiceLines).toEqual([
      { description: "範例補充包 A", quantity: 2, unitPrice: 120, amount: 200 },
      {
        description: "範例補充包 B",
        quantity: null,
        unitPrice: null,
        amount: 150,
      },
    ]);
    expect(
      (await searchActivity(db, { q: "補充包", to: "2026-09-30" })).items,
    ).toEqual([]);

    expect(linked((await searchActivity(db, { q: "範例商店" })).items)).toEqual(
      [expected],
    );
    expect(
      linked(
        (await searchActivity(db, { q: "範例商店", from: "2026-10-01" })).items,
      ),
    ).toEqual([expected]);
    expect(
      (await searchActivity(db, { q: "範例商店", to: "2026-09-30" })).items,
    ).toEqual([]);
    expect(
      linked((await searchActivity(db, { q: "範例扣款" })).items).filter(
        ({ invoiceId }) => invoiceId,
      ),
    ).toEqual([expected]);
  });

  it("搜尋先排除日期區間外的交易，可從同一天接續翻頁", async () => {
    await db
      .prepare(
        `
      WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i < 147)
      INSERT INTO bank_transactions (id, connector_id, account_id, source_id, posted_date, amount, currency, description, created_at, updated_at)
      SELECT 'page-' || i, 'esun', 'deposit-1', 'page-' || i,
        date('2025-12-31', '-' || (i / 4) || ' days'), -i-1, 'TWD', '分頁測試', '2025-12-31', '2025-12-31'
      FROM seq
    `,
      )
      .run();
    await db
      .prepare(
        "INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, created_at, updated_at) VALUES ('page-0', 1, '2025-12-31', '2025-12-31')",
      )
      .run();
    const analysis = await analyzeActivities(db, {
      from: "2025-11-01",
      to: "2025-12-31",
      flow: "expense",
      groupBy: ["month"],
      orderBy: "count",
      limit: 1,
      metrics: ["count", "sum"],
    });
    expect(analysis).toMatchObject({
      totalGroups: 2,
      truncated: true,
      groups: [{ group: { month: "2025-12" }, count: 123, sum: 7749 }],
    });
    const search = async (filter: string) => {
      const response = await activityRoutes.request(
        "/activity/search?maxAmount=2&to=2025-12-31" + filter,
        undefined,
        { DB: db },
      );
      const { items } = (await response.json()) as {
        items: { transactionId: string }[];
      };
      return items.map((item) => item.transactionId).sort();
    };
    expect(await search("&cashFlowInclusion=all")).toEqual([
      "page-0",
      "page-1",
    ]);
    expect(await search("")).toEqual(["page-0", "page-1"]);
    expect(await search("&cashFlowInclusion=included")).toEqual(["page-1"]);
    expect(await search("&cashFlowInclusion=excluded")).toEqual(["page-0"]);
    const input = { q: "分頁測試", from: "2025-11-26", to: "2025-11-27" };
    const result = await searchActivity(db, input);
    expect(result.items).toHaveLength(8);
    const large = await searchActivity(db, {
      q: "",
      minAmount: 140,
      to: "2025-12-31",
    });
    expect(large.items).toHaveLength(9);
    const first = await searchActivity(db, { q: input.q });
    expect(first.items).toHaveLength(30);
    const second = await searchActivity(db, { q: input.q }, first.items.at(-1));
    expect(second.items).toHaveLength(30);
    expect(activityDateKey(second.items[0]!)).toBe(
      activityDateKey(first.items[29]!),
    );
    expect(
      new Set([...first.items, ...second.items].map((item) => item.id)).size,
    ).toBe(60);
  });
  it("同分商家超過一頁仍能取齊，同名帳戶能跨期對齊且保留換匯小數", async () => {
    await db.batch([
      db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<101)
        INSERT INTO invoices(id,connector_id,source_id,invoice_date,seller_name,amount,created_at,updated_at)
        SELECT 'shop-'||i,'einvoice','shop-'||i,'2027-01-01','商店'||i,10,'2027-01-01','2027-01-01' FROM seq`),
      db.prepare(
        "INSERT INTO exchange_rates(currency,rate_to_twd,updated_at) VALUES ('USD',31.25,'2027-01-01') ON CONFLICT(currency) DO UPDATE SET rate_to_twd=31.25",
      ),
      ...["fixture-a", "fixture-b"].flatMap((id) => [
        db
          .prepare(
            `INSERT INTO bank_accounts(id,connector_id,source_id,account_type,account_name,currency,created_at,updated_at)
        VALUES (?1,'esun',?1,'savings','相同名稱','USD','2027-01-01','2027-01-01')`,
          )
          .bind(id),
        ...["2027-01-02", "2027-02-02"].map((day) =>
          db
            .prepare(
              `INSERT INTO bank_transactions(id,connector_id,account_id,source_id,posted_date,amount,currency,description,created_at,updated_at)
        VALUES (?1,'esun',?2,?1,?3,-1,'USD','測試',?3,?3)`,
            )
            .bind(id + day, id, day),
        ),
      ]),
    ]);
    const input = analysisSchema.parse({
      from: "2027-01-01",
      to: "2027-01-01",
      flow: "expense",
      groupBy: ["merchant"],
      limit: 100,
    });
    const first = await analyzeActivities(db, input);
    expect(first).toMatchObject({
      nextOffset: 100,
      totalGroups: 101,
      truncated: true,
    });
    const last = await analyzeActivities(db, {
      ...input,
      offset: first.nextOffset!,
    });
    expect(last).toMatchObject({ nextOffset: null, truncated: false });
    expect(
      new Set(
        [...first.groups, ...last.groups].map((row) => row.group.merchant),
      ).size,
    ).toBe(101);
    const keys = async (day: string) => {
      const result = await analyzeActivities(db, {
        ...input,
        from: day,
        to: day,
        groupBy: ["account"],
      });
      expect(result.groups).toHaveLength(2);
      expect(JSON.stringify(result)).not.toContain("fixture-");
      return result.groups.map((row) => {
        expect(row).toMatchObject({ sum: 31.25 });
        const account = row.group.account;
        if (!account || typeof account === "string")
          throw new Error("missing account");
        expect(account.key).toBeTruthy();
        return account.key;
      });
    };
    const january = await keys("2027-01-02");
    expect(new Set(january).size).toBe(2);
    expect(await keys("2027-02-02")).toEqual(january);
  });
});
