import { expect, test } from "@playwright/test";

const bankData = {
  accounts: [
    {
      id: "taishin-deposit",
      connectorId: "taishin",
      sourceId: "deposit-812",
      institutionName: "台新銀行",
      bankCode: "812",
      accountName: "薪轉戶",
      accountType: "savings",
      balance: 742_880,
      currency: "TWD",
      asOfAt: "2026-08-08T14:30:00+08:00",
    },
    {
      id: "taishin-card",
      connectorId: "taishin",
      sourceId: "card-812",
      institutionName: "台新銀行",
      bankCode: "812",
      accountName: "台新信用卡",
      accountType: "credit",
      balance: -10_060,
      currency: "TWD",
      paymentDueDate: "2026-08-20",
    },
    {
      id: "obank-usd",
      connectorId: "obank",
      sourceId: "deposit-048",
      institutionName: "王道銀行",
      bankCode: "048",
      accountName: "美元活存",
      accountType: "savings",
      balance: 1_000,
      currency: "USD",
      asOfAt: "2026-08-08T12:00:00+08:00",
    },
    {
      id: "sinopac-jpy",
      connectorId: "sinopac",
      sourceId: "card-jpy",
      institutionName: "永豐銀行",
      bankCode: "807",
      accountName: "永豐信用卡（JPY）",
      accountType: "credit",
      balance: -10_000,
      currency: "JPY",
      paymentDueDate: "2026-10-08",
    },
    {
      id: "unknown-card",
      connectorId: "sinopac",
      sourceId: "card-unknown",
      institutionName: "永豐銀行",
      bankCode: "807",
      accountName: "餘額未知的信用卡",
      accountType: "credit",
      balance: null,
      currency: "TWD",
    },
  ],
  transactions: [],
};

test.beforeEach(async ({ page }) => {
  const manualAssets = [
    {
      id: "home",
      name: "自住房屋",
      category: "real_estate",
      note: null,
      currency: "TWD",
      createdAt: "2026-01-01",
      value: 1_600_000,
      date: "2026-08-03",
    },
  ];
  const manualAssetHistory = new Map([
    ["home", [{ date: "2026-08-03", value: 1_600_000 }]],
  ]);
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (!path.startsWith("/api/")) {
      await route.continue();
      return;
    }
    let body: unknown;
    if (path === "/api/runtime") body = { demoMode: true };
    else if (path === "/api/sync-jobs") body = [];
    else if (path === "/api/sync-reports/latest") body = null;
    else if (path === "/api/bank") body = bankData;
    else if (
      [
        "/api/invoices",
        "/api/activity/invoice-mappings",
        "/api/activity/invoice-matching-rules",
        "/api/history/net-worth/chart",
      ].includes(path)
    )
      body = [];
    else if (path === "/api/bank/accounts") body = bankData.accounts;
    else if (path === "/api/bank/bills")
      body = [
        {
          id: "sinopac-bill-jpy",
          connectorId: "sinopac",
          accountId: "sinopac-jpy",
          sourceId: "sinopac-bill-jpy",
          billingPeriod: "2026-09",
          statementAmount: 10_000,
          paidAmount: 0,
          isPaid: 0,
          paymentDueDate: "2026-10-08",
          currency: "JPY",
        },
        {
          id: "bill-1",
          connectorId: "taishin",
          accountId: "taishin-card",
          sourceId: "bill-1",
          billingPeriod: "2026-08",
          statementAmount: 10_060,
          paidAmount: 3_060,
          isPaid: 0,
          paymentDueDate: "2026-08-20",
          currency: "TWD",
        },
        {
          id: "bill-2",
          connectorId: "taishin",
          accountId: "taishin-card",
          sourceId: "bill-2",
          billingPeriod: "2026-07",
          statementAmount: 8_000,
          isPaid: null,
          paymentDueDate: "2026-07-20",
          currency: "TWD",
        },
      ];
    else if (path === "/api/investments")
      body = [
        {
          id: "0050",
          connectorId: "tdcc",
          sourceId: "0050",
          assetType: "etf",
          symbol: "0050",
          name: "元大台灣50",
          quantity: 1_000,
          marketValue: 925_000,
          currency: "TWD",
          asOfDate: "2026-08-08",
        },
        {
          id: "00878",
          connectorId: "tdcc",
          sourceId: "00878",
          assetType: "etf",
          symbol: "00878",
          name: "國泰永續高股息",
          quantity: 10_000,
          marketValue: 268_800,
          currency: "TWD",
          asOfDate: "2026-08-08",
        },
        {
          id: "binance-btc",
          connectorId: "binance",
          sourceId: "BTC",
          assetType: "crypto",
          symbol: "BTC",
          name: "Bitcoin",
          quantity: 0.05,
          marketValue: 3_000,
          currency: "USD",
          asOfDate: "2026-08-08",
        },
        {
          id: "max-twd",
          connectorId: "max",
          sourceId: "TWD",
          assetType: "crypto",
          symbol: "TWD",
          name: "新台幣",
          quantity: 20_000,
          marketValue: 20_000,
          currency: "TWD",
          asOfDate: "2026-08-08",
        },
      ];
    else if (path === "/api/investment-transactions")
      body = [
        {
          id: "trade-1",
          connectorId: "tdcc",
          accountId: "tdcc",
          sourceId: "trade-1",
          name: "元大台灣50",
          assetType: "etf",
          transactionName: "買進",
          tradeDate: "2026-08-01",
          quantity: 100,
          currency: "TWD",
        },
        {
          id: "trade-2",
          connectorId: "sinotrade",
          accountId: "sinotrade:TW:9999:0000001",
          sourceId: "trade-2",
          name: "虛構 ETF",
          assetType: "etf",
          transactionCode: "S",
          transactionName: "賣出",
          tradeDate: "2026-07-15",
          quantity: 5,
          price: 120,
          amount: 597,
          realizedPnl: 97,
          currency: "TWD",
        },
        {
          id: "trade-3",
          connectorId: "sinotrade",
          accountId: "sinotrade:TW:9999:0000001",
          sourceId: "trade-3",
          name: "虛構成長 ETF",
          assetType: "etf",
          transactionCode: "S",
          transactionName: "賣出",
          tradeDate: "2026-07-01",
          quantity: 2000,
          price: 15.11,
          amount: 30_000,
          realizedPnl: null,
          currency: "TWD",
        },
      ];
    else if (path === "/api/manual-assets" && method === "GET")
      body = manualAssets;
    else if (path === "/api/manual-assets" && method === "POST") {
      const input = route.request().postDataJSON();
      const id = `manual-${manualAssets.length + 1}`;
      manualAssets.push({
        id,
        name: input.name,
        category: input.category,
        note: input.note || null,
        currency: input.currency,
        createdAt: "2026-08-09",
        value: input.value,
        date: input.date,
      });
      manualAssetHistory.set(id, [{ date: input.date, value: input.value }]);
      body = { id };
    } else if (
      path.match(/^\/api\/manual-assets\/[^/]+\/history$/) &&
      method === "GET"
    ) {
      const assetId = path.split("/")[3]!;
      body = manualAssetHistory.get(assetId) ?? [];
    } else if (
      path.match(/^\/api\/manual-assets\/[^/]+\/history$/) &&
      method === "POST"
    ) {
      const assetId = path.split("/")[3]!;
      const input = route.request().postDataJSON();
      // 後端以日期 upsert，同一天只留一筆。
      manualAssetHistory.set(assetId, [
        ...manualAssetHistory
          .get(assetId)!
          .filter((entry) => entry.date !== input.date),
        input,
      ]);
      Object.assign(
        manualAssets.find((asset) => asset.id === assetId)!,
        input,
      );
      body = { success: true };
    } else if (path === "/api/exchange-rates")
      body = [
        { currency: "USD", rateTwd: 32, updatedAt: "2026-08-08" },
        { currency: "JPY", rateTwd: 0.2, updatedAt: "2026-08-08" },
      ];
    else if (path === "/api/activity/recurring-expenses")
      body = { active: [], paused: [], excluded: [], missing: [] };
    else throw new Error(`Unexpected assets E2E request: ${path}`);

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  });
});

test("資產清冊區分待繳與未知金額，並可新增手動資產", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/#/assets");

  await expect(
    page.getByRole("heading", { name: "資產清冊", exact: true }),
  ).toBeVisible();

  await expect(page.getByRole("region", { name: "淨資產" })).toContainText(
    "信用卡負債資料不完整",
  );
  const ledger = page
    .locator('section[aria-label="資產清冊"]')
    .filter({ visible: true });
  // 扣款帳戶選單的選項也會列出帳戶名稱，只檢查帳戶列表本身。
  await expect(
    ledger.getByRole("paragraph").filter({ hasText: /^薪轉戶$/ }),
  ).toBeVisible();
  await ledger.getByRole("button", { name: /^永豐銀行/ }).click();
  const jpyCard = ledger
    .getByText("永豐信用卡（JPY）", { exact: true })
    .filter({ visible: true })
    .locator("../..");
  await expect(jpyCard).toContainText("−JP¥10,000");
  await expect(jpyCard).toContainText("本期待繳 JP¥10,000");
  await expect(jpyCard).toContainText("未繳款");
  await expect(
    ledger.getByText("餘額未知的信用卡", { exact: true }).locator("../.."),
  ).toContainText("剩餘應繳金額未取得");
  await ledger.getByRole("button", { name: /^台新銀行/ }).click();
  await expect(
    ledger.getByText("本期待繳 NT$7,000", { exact: false }),
  ).toContainText("部分繳款 · 已繳 NT$3,060 · 期限 2026/8/20");
  await ledger
    .locator("summary")
    .filter({ hasText: "查看信用卡帳單" })
    .first()
    .click();
  await expect(
    ledger.getByText("2026-08 · 期限 2026/8/20 · 部分繳款 · 已繳 NT$3,060"),
  ).toBeVisible();
  await expect(
    ledger.getByText("2026-07 · 期限 2026/7/20 · 狀態未知"),
  ).toBeVisible();
  await ledger.getByRole("button", { name: /^投資/ }).click();
  await expect(
    page.getByRole("heading", { name: "投資組合", exact: true }),
  ).toBeVisible();
  await page.getByRole("tab", { name: "交易紀錄", exact: true }).click();
  await expect(page.getByText("買進 · 2026/8/1 · 100 股")).toBeVisible();
  await expect(
    page.getByText("賣出 · 2026/7/15 · 5 股 · 成交價 120"),
  ).toBeVisible();
  await expect(page.getByText("已實現損益 NT$97")).toBeVisible();
  await expect(page.getByText("損益未提供")).toBeVisible();

  // 加密貨幣是獨立大類，依交易所分區且不需展開；投資面板不含加密貨幣。
  await ledger.getByRole("button", { name: /^加密貨幣/ }).click();
  await expect(
    page.getByRole("heading", { name: "交易所持倉", exact: true }),
  ).toBeVisible();
  await expect(ledger.getByRole("region", { name: "Binance" })).toContainText(
    "BTC",
  );
  await expect(
    ledger.getByRole("region", { name: "MAX 交易所" }),
  ).toContainText("NT$20,000");

  await ledger.getByRole("button", { name: /^其他資產/ }).click();
  await expect(ledger.getByRole("button", { name: /^自住房屋/ })).toBeVisible();
  await ledger.getByRole("button", { name: /^自住房屋/ }).click();
  await expect(
    ledger.getByRole("heading", { name: "估值歷史", exact: true }),
  ).toBeVisible();
  await expect(page).toHaveURL(/#\/assets$/);

  const addAsset = ledger.getByRole("button", {
    name: "新增資產",
    exact: true,
  });
  await addAsset.click();
  const editor = page.getByRole("dialog", { name: "新增資產" });
  await expect(editor).toBeVisible();
  await editor.getByLabel("名稱").fill("緊急預備金");
  await editor.getByLabel("目前估值").fill("300000");
  await editor.getByRole("button", { name: "儲存", exact: true }).click();
  await expect(ledger.getByText("緊急預備金", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/#\/assets$/);

  // 到期回收：估值記為 0 後收進「已結清」，資產與歷史都保留，不必刪除。
  const reserve = ledger.getByRole("button", { name: /^緊急預備金/ });
  await reserve.click();
  const valuation = ledger.getByLabel("估值（TWD）");
  const update = ledger.getByRole("button", { name: "更新估值", exact: true });
  const draft = ledger
    .locator("[data-block-auto-reload]")
    .filter({ has: page.getByLabel("估值（TWD）") });
  await valuation.fill("100");
  await expect(draft).toBeVisible();
  await valuation.clear();
  await expect(draft).toHaveCount(0);
  await expect(update).toBeDisabled();
  await valuation.fill("0");
  await expect(draft).toBeVisible();
  await update.click();
  const settled = ledger.getByRole("button", { name: "已結清（1）" });
  await expect(settled).toBeVisible();
  await expect(reserve).toBeHidden();
  await settled.click();
  await expect(reserve).toBeVisible();
});

test("總覽配置以總資產為分母，桌面選取清冊、手機定位分類", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/#/overview");
  const summary = page.getByRole("region", { name: "淨資產", exact: true });
  const crypto = summary.getByRole("button", { name: /加密貨幣/ });
  await expect(crypto).toContainText("3.1%");
  await crypto.click();
  const ledger = page.getByRole("region", { name: "資產清冊", exact: true });
  await expect(
    ledger.getByRole("button", { name: /^加密貨幣/ }),
  ).toHaveAttribute("aria-pressed", "true");
  await summary.getByRole("button", { name: /其他資產/ }).click();
  await expect(
    ledger.getByRole("button", { name: /^其他資產/ }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.goBack();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "隱藏金額" }).click();
  await expect(summary).not.toContainText("%");
  await summary.getByRole("button", { name: /投資/ }).click();
  const title = ledger.getByRole("heading", { name: "投資", exact: true });
  await expect(title).toBeFocused();
  await expect(title).toBeInViewport();
});
