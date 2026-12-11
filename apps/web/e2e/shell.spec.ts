import { expect, test } from "@playwright/test";

/** 只比對 API 路徑；開發模式的 `/@fs/.../shared/api/*.ts` 模組不得被當成 API 攔截。 */
function isApiPath(prefix: string) {
  return (url: URL) => url.pathname.startsWith(prefix);
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith("/api/")) {
      await route.continue();
      return;
    }
    let body: unknown;
    if (path === "/api/runtime") body = { demoMode: true };
    else if (path === "/api/bank") body = { accounts: [], transactions: [] };
    else if (path === "/api/investments") body = [];
    else if (path === "/api/investment-transactions") body = [];
    else if (path === "/api/invoices") body = [];
    else if (path === "/api/activity/invoice-mappings") body = [];
    else if (path === "/api/activity/invoice-matching-rules") body = [];
    else if (path === "/api/manual-assets") body = [];
    else if (path === "/api/exchange-rates") body = [];
    else if (path === "/api/history/net-worth/chart") body = [];
    else if (path === "/api/sync-jobs") body = [];
    else if (path === "/api/sync-reports/latest") body = null;
    else if (path === "/api/classification/categories")
      body = [
        { id: "food", label: "餐飲", sortOrder: 1, isSystem: true },
        { id: "other", label: "未分類", sortOrder: 2, isSystem: true },
      ];
    else if (path === "/api/classification/rules") body = [];
    else if (path.includes("/connectors/") && path.endsWith("/settings"))
      body = { configured: false, publicConfig: {} };
    else throw new Error(`Unexpected API request in E2E mock: ${path}`);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  });
});

test("excludes a bank transaction from activity calculations and restores it", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "standalone", {
      configurable: true,
      value: true,
    });
  });
  let excludedFromCalculation = false;
  const month = new Date().toISOString().slice(0, 7);

  await page.route(isApiPath("/api/bank"), async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        accounts: [
          {
            id: "account-1",
            connectorId: "cathaybk",
            sourceId: "account-source-1",
            institutionName: "測試銀行",
            accountName: "活期帳戶",
            accountType: "checking",
            currency: "TWD",
          },
        ],
        transactions: [
          {
            id: "transaction-1",
            connectorId: "cathaybk",
            accountId: "account-1",
            sourceId: "transaction-source-1",
            postedDate: `${month}-07`,
            amount: -8318,
            currency: "TWD",
            description: "台新卡費",
            status: "posted",
            excludedFromCalculation,
            classification: {
              categoryId: "other",
              label: "未分類",
              source: "fallback",
            },
          },
        ],
      }),
    });
  });
  await page.route(
    "**/api/bank/transactions/transaction-1/calculation",
    async (route) => {
      const body = route.request().postDataJSON() as {
        excludedFromCalculation: boolean;
      };
      excludedFromCalculation = body.excludedFromCalculation;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ success: true, excludedFromCalculation }),
      });
    },
  );

  await page.goto("/#/activity");
  const expenseSlice = page.getByRole("button", {
    name: "未分類 100.0% NT$8,318",
  });
  await expect(expenseSlice).toBeVisible();

  await page.getByRole("button", { name: "查看 台新卡費 活動詳情" }).click();
  await expect(page.getByRole("heading", { name: "活動明細" })).toBeVisible();
  await page
    .getByRole("checkbox", { name: "排除 台新卡費 的統計計算" })
    .click();
  const calculationDialog = page.getByRole("dialog", {
    name: "排除統計計算",
  });
  await expect(calculationDialog).toBeVisible();
  await expect(
    calculationDialog.getByRole("checkbox", {
      name: "同時新增分類規則",
    }),
  ).not.toBeChecked();
  await calculationDialog.getByRole("button", { name: "取消" }).click();
  await expect(calculationDialog).toBeHidden();
  await expect(
    page.getByRole("checkbox", { name: "排除 台新卡費 的統計計算" }),
  ).not.toBeChecked();
  await expect(expenseSlice).toBeVisible();

  await page
    .getByRole("checkbox", { name: "排除 台新卡費 的統計計算" })
    .click();
  await calculationDialog.getByRole("button", { name: "確認排除" }).click();
  await expect(calculationDialog).toBeHidden();
  await expect(
    page.getByRole("checkbox", { name: "恢復 台新卡費 的統計計算" }),
  ).toBeChecked();
  await expect(expenseSlice).toBeHidden();

  // 月收支列出不計入的筆數，「查看」後清單只剩已排除的活動。
  await page.getByRole("button", { name: "關閉活動明細" }).first().click();
  await expect(page.getByText("另有 1 筆不計入收支")).toBeVisible();
  await page.getByRole("button", { name: "查看", exact: true }).click();
  await expect(
    page.getByRole("heading", {
      name: `${Number(month.slice(5))} 月 · 不計入`,
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: "查看 台新卡費 活動詳情" }).click();
  await page
    .getByRole("checkbox", { name: "恢復 台新卡費 的統計計算" })
    .click();
  await expect(expenseSlice).toBeVisible();
  await expect(page.getByText("另有 1 筆不計入收支")).toBeHidden();
});

test("manually maps, manages, and separates a same-day invoice transaction on mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const month = new Date().toISOString().slice(0, 7);
  let mappings: Array<{
    invoiceId: string;
    transactionId: string | null;
    decision: "linked" | "separate";
    updatedAt: string;
  }> = [];
  let summaryPrefix: string | undefined;
  await page.route(isApiPath("/api/activity/invoice-matching-rules"), (route) =>
    route.fulfill({
      json: summaryPrefix
        ? [{ id: "rule", sellerName: "合成發票商店", summaryPrefix }]
        : [],
    }),
  );

  await page.route(
    isApiPath("/api/activity/invoice-mappings"),
    async (route) => {
      const request = route.request();
      const invoiceId = new URL(request.url()).pathname.split("/").at(-1)!;
      if (request.method() === "PUT") {
        const body = request.postDataJSON() as {
          transactionId: string;
          summaryPrefix?: string;
        };
        summaryPrefix = body.summaryPrefix;
        const preference = {
          invoiceId,
          transactionId: body.transactionId,
          decision: "linked" as const,
          updatedAt: new Date().toISOString(),
        };
        mappings = [preference];
        await route.fulfill({ json: preference });
        return;
      }
      if (request.method() === "DELETE") {
        const preference = {
          invoiceId,
          transactionId: null,
          decision: "separate" as const,
          updatedAt: new Date().toISOString(),
        };
        mappings = [preference];
        await route.fulfill({ json: preference });
        return;
      }
      await route.fulfill({ json: mappings });
    },
  );
  await page.route(isApiPath("/api/bank"), async (route) => {
    await route.fulfill({
      json: {
        accounts: [
          {
            id: "card-1",
            connectorId: "sinopac",
            sourceId: "card-source-1",
            institutionName: "測試銀行",
            accountName: "信用卡",
            accountType: "credit",
            currency: "TWD",
          },
        ],
        transactions: [
          {
            id: "synthetic-drink",
            connectorId: "sinopac",
            accountId: "card-1",
            sourceId: "transaction-source-1",
            postedDate: `${month}-06`,
            amount: -180,
            currency: "TWD",
            description: "測試飲料店",
            counterparty: "測試飲料店",
            status: "posted",
            excludedFromCalculation: false,
            classification: {
              categoryId: "food",
              label: "餐飲",
              source: "fallback",
            },
          },
          {
            id: "synthetic-meal",
            connectorId: "sinopac",
            accountId: "card-1",
            sourceId: "transaction-source-2",
            postedDate: `${month}-07`,
            amount: -250,
            currency: "TWD",
            description: "測試飲料分店",
            counterparty: "測試飲料分店",
            status: "posted",
            excludedFromCalculation: false,
            classification: {
              categoryId: "food",
              label: "餐飲",
              source: "fallback",
            },
          },
        ],
      },
    });
  });
  await page.route(isApiPath("/api/invoices"), async (route) => {
    const path = new URL(route.request().url()).pathname;
    const invoice = {
      id: "invoice-1",
      connectorId: "einvoice",
      sourceId: "invoice-source-1",
      invoiceDate: `${month}-06T12:00:00.000Z`,
      invoiceNumber: "TEST-0001",
      sellerName: "合成發票商店",
      amount: 120,
    };
    await route.fulfill({
      json:
        path === "/api/invoices/invoice-1"
          ? {
              ...invoice,
              items: [
                {
                  id: "invoice-line-1",
                  sourceId: "invoice-line-source-1",
                  lineNumber: 1,
                  description: "測試品項",
                  quantity: 1,
                  unitPrice: 120,
                  amount: 120,
                },
              ],
            }
          : summaryPrefix
            ? [
                invoice,
                {
                  ...invoice,
                  id: "invoice-2",
                  sourceId: "invoice-source-2",
                  invoiceNumber: "TEST-0002",
                  invoiceDate: `${month}-07`,
                  amount: 40,
                },
              ]
            : [invoice],
    });
  });

  await page.goto("/#/activity");
  await page
    .getByRole("button", { name: "查看 合成發票商店 活動詳情" })
    .click();
  await expect(page.getByText("測試品項", { exact: true })).toBeVisible();
  await expect(page.getByText("尚未找到銀行／信用卡交易")).toBeVisible();
  await page.getByRole("button", { name: "配對交易" }).click();
  await expect(
    page.getByRole("heading", { name: "選擇候選交易" }),
  ).toBeVisible();
  await page
    .getByRole("button", {
      name: /^測試飲料店 測試銀行/,
    })
    .click();
  await page.getByRole("button", { name: "下一步" }).click();
  await expect(
    page.getByRole("heading", { name: "確認合併這兩筆？" }),
  ).toBeVisible();
  await expect(page.getByText("差額 NT$60", { exact: true })).toBeVisible();
  await page
    .getByRole("checkbox", { name: "以後自動配對相同賣方與刷卡摘要" })
    .check();
  const prefixInput = page.getByRole("textbox", { name: "刷卡摘要開頭" });
  await prefixInput.fill("無關");
  await expect(page.getByRole("button", { name: "確認配對" })).toBeDisabled();
  await prefixInput.fill("測試飲料");
  await page.getByRole("button", { name: "確認配對" }).click();

  await expect(page.getByText("已完成配對並儲存配對規則")).toBeVisible();
  expect(summaryPrefix).toBe("測試飲料");
  await page.reload();
  await expect(
    page.getByRole("button", { name: "查看 測試飲料分店 活動詳情" }),
  ).toContainText("已配對發票");
  const mappedActivityRow = page.getByRole("button", {
    name: "查看 測試飲料店 活動詳情",
  });
  await expect(mappedActivityRow).toContainText("測試銀行 · 信用卡");
  await expect(mappedActivityRow).toContainText("餐飲");
  await expect(mappedActivityRow).toContainText("已配對發票");
  await mappedActivityRow.click();
  const detail = page.getByRole("dialog", { name: "活動明細" });
  await expect(
    detail
      .getByText("銀行／信用卡原始名稱")
      .locator("..")
      .getByText("測試飲料店", { exact: true }),
  ).toBeVisible();
  await expect(
    detail
      .getByText("發票商家名稱")
      .locator("..")
      .getByText("合成發票商店", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "管理配對" }).click();
  await page.getByRole("button", { name: "解除並保持分開" }).click();
  await expect(page.getByText("已解除配對，兩筆活動將保持分開")).toBeVisible();
  await expect(page.getByText("合成發票商店").first()).toBeVisible();
  await expect(page.getByText("測試飲料店").first()).toBeVisible();
});

test("keeps showing the cached overview when reopening while API requests fail", async ({
  page,
}) => {
  // 可暫停 IndexedDB 開啟完成，模擬行動裝置離線冷啟動時 API 立即失敗、快取較晚才還原。
  await page.addInitScript(() => {
    if (sessionStorage.getItem("hold-cache-restore") !== "1") return;
    let holding = true;
    const held: IDBOpenDBRequest[] = [];
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (
      this: IDBFactory,
      ...args: Parameters<IDBFactory["open"]>
    ) {
      const request = open.apply(this, args);
      request.addEventListener("success", (event) => {
        if (!holding) return;
        event.stopImmediatePropagation();
        held.push(request);
      });
      return request;
    };
    Object.assign(window, {
      releaseCacheRestore: () => {
        holding = false;
        for (const request of held.splice(0))
          request.dispatchEvent(new Event("success"));
      },
    });
  });
  const netWorth = page.getByRole("region", { name: "淨資產" });
  const persistedQueryKeys = () =>
    page.evaluate(
      () =>
        new Promise<string[]>((resolve) => {
          const request = indexedDB.open("taiwan-fin-hub-query-cache");
          request.onerror = () => resolve([]);
          request.onsuccess = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains("snapshots")) {
              resolve([]);
              return;
            }
            const read = db
              .transaction("snapshots")
              .objectStore("snapshots")
              .get("default");
            read.onerror = () => resolve([]);
            read.onsuccess = () =>
              resolve(
                (read.result?.entries ?? []).map(
                  (entry: { queryKey: unknown[] }) => String(entry.queryKey[0]),
                ),
              );
          };
        }),
    );
  await page.route(isApiPath("/api/bank/bills"), (route) =>
    route.fulfill({ json: [] }),
  );

  await page.goto("/");
  await expect(netWorth).toBeVisible();
  await expect.poll(persistedQueryKeys).toContain("bank");

  // 模擬離線重開：本機快取已還原，但所有 API 請求都失敗。
  await page.route("**/api/**", async (route) => {
    if (new URL(route.request().url()).pathname.startsWith("/api/"))
      await route.abort("internetdisconnected");
    else await route.fallback();
  });
  const bankRequestFailed = page.waitForEvent("requestfailed", (request) =>
    new URL(request.url()).pathname.startsWith("/api/bank"),
  );
  await page.reload();
  await bankRequestFailed;

  await expect(page.getByText("無法載入總覽")).toHaveCount(0);
  await expect(netWorth).toBeVisible();

  // 快取還原完成前暫停查詢：API 已失敗也只顯示載入中，不閃現錯誤頁。
  await page.evaluate(() => sessionStorage.setItem("hold-cache-restore", "1"));
  const runtimeRequestFailed = page.waitForEvent(
    "requestfailed",
    (request) => new URL(request.url()).pathname === "/api/runtime",
  );
  const heldBankRequestFailed = page.waitForEvent("requestfailed", (request) =>
    new URL(request.url()).pathname.startsWith("/api/bank"),
  );
  await page.reload();
  await runtimeRequestFailed;
  await expect(page.getByText("載入總覽中")).toBeVisible();
  await expect(page.getByText("無法載入總覽")).toHaveCount(0);

  // 還原逾時後照常查詢；快取之後才還原時，總覽仍要更新，不必切換頁面重新掛載。
  await heldBankRequestFailed;
  await page.evaluate(() =>
    (
      window as unknown as { releaseCacheRestore: () => void }
    ).releaseCacheRestore(),
  );
  await expect(netWorth).toBeVisible();
  await expect(page.getByText("無法載入總覽")).toHaveCount(0);
});
