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
    else if (path === "/api/bank/accounts" || path === "/api/bank/bills")
      body = [];
    else if (path === "/api/activity/recurring-expenses")
      body = { active: [], paused: [], excluded: [], missing: [] };
    else if (path === "/api/investments") body = [];
    else if (path === "/api/investment-transactions") body = [];
    else if (path === "/api/invoices") body = [];
    else if (path === "/api/activity/bounds") body = { earliestMonth: null };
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

test("總覽本月收支可直達收支明細與現金流，跨夜更新同期且捷徑歷程保留原月份", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2026-02-10T23:59:50+08:00") });
  await page.route(
    (url) => url.pathname === "/api/bank",
    (route) =>
      route.fulfill({
        json: {
          accounts: [],
          transactions: [
            {
              id: "0",
              postedDate: "2026-02-05",
              amount: 100,
              description: "測試薪資",
            },
            {
              id: "1",
              postedDate: "2026-02-05",
              amount: -50,
              description: "測試消費",
              category: true,
            },
            {
              id: "2",
              postedDate: "2026-01-05",
              amount: -50,
              description: "上月前期消費",
              category: true,
            },
            {
              id: "3",
              postedDate: "2026-01-11",
              amount: -50,
              description: "上月跨日消費",
              category: true,
            },
            {
              id: "4",
              postedDate: "2026-03-01",
              amount: 100,
              description: "下月薪資",
            },
            {
              id: "5",
              postedDate: "2026-03-01",
              amount: -30,
              description: "下月消費",
              category: true,
            },
          ].map(({ category, ...item }) => ({
            ...item,
            accountId: "example",
            connectorId: "manual",
            sourceId: item.id,
            currency: "TWD",
            classification: category
              ? { categoryId: "food", label: "餐飲", source: "system_rule" }
              : undefined,
            status: "posted",
          })),
        },
      }),
  );
  await page.goto("/");
  const summary = page.getByRole("region", { name: "本月收支" });
  const list = page.getByRole("region", { name: "活動列表" });
  await expect(summary.getByRole("button", { name: /支出/ })).toContainText(
    "持平",
  );
  // 停留跨台北午夜，不依賴視窗焦點事件即納入上月 11 日消費。
  await page.clock.fastForward(15_000);
  await expect(summary.getByRole("button", { name: /支出/ })).toContainText(
    "↓ 50.0%",
  );
  await expect(summary).not.toContainText("減少 NT$50");
  await summary.getByRole("button", { name: "查看分類比較" }).click();
  await expect(summary.getByRole("button", { name: /餐飲/ })).toContainText(
    "減少 NT$50",
  );
  await page.getByRole("button", { name: "隱藏金額" }).click();
  await expect(summary).not.toContainText("%");
  await expect(summary).not.toContainText("NT$");
  await page.getByRole("button", { name: "顯示金額" }).click();
  await summary.getByRole("button", { name: /餐飲/ }).click();
  await expect(list.getByText("測試消費", { exact: true })).toBeVisible();
  await expect(list.getByText("清除分類")).toBeVisible();
  await page.goBack();
  for (const [label, shown, hidden] of [
    ["收入", "測試薪資", "測試消費"],
    ["支出", "測試消費", "測試薪資"],
  ]) {
    await summary.getByRole("button", { name: new RegExp(label) }).click();
    await expect(list.getByText(shown, { exact: true })).toBeVisible();
    await expect(list.getByText(hidden, { exact: true })).toHaveCount(0);
    await page.goBack();
  }
  // 跨月後按前進回到先前點擊的「支出」捷徑，仍顯示原本的 2 月支出。
  await page.clock.setSystemTime(new Date("2026-03-01T12:00:00+08:00"));
  await page.goForward();
  await expect(
    page.getByRole("button", { name: "2026 年 2 月" }),
  ).toBeVisible();
  await expect(list.getByText("測試消費", { exact: true })).toBeVisible();
  await expect(list.getByText("下月消費", { exact: true })).toHaveCount(0);
  await page.goBack();
  await page.setViewportSize({ width: 390, height: 844 });
  await summary.getByRole("button", { name: /淨流入/ }).click();
  await expect(page.getByRole("region", { name: "現金流趨勢" })).toBeVisible();
  await page.goBack();
  await summary.getByRole("button", { name: /查看活動/ }).click();
  await expect(
    page.getByRole("button", { name: "2026 年 3 月" }),
  ).toBeVisible();
  await expect(list.getByText("下月薪資", { exact: true })).toBeVisible();
  await expect(list.getByText("下月消費", { exact: true })).toBeVisible();
  await expect(list.getByText("測試消費", { exact: true })).toHaveCount(0);
  // 收支篩選換月後保留。
  const flows = page.getByRole("group", { name: "收支篩選" });
  await flows.getByRole("button", { name: "支出" }).click();
  await expect(list.getByText("下月薪資", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "上個月" }).click();
  await expect(list.getByText("測試消費", { exact: true })).toBeVisible();
  await expect(list.getByText("測試薪資", { exact: true })).toHaveCount(0);
  await flows.getByRole("button", { name: "全部" }).click();
  await expect(list.getByText("測試薪資", { exact: true })).toBeVisible();
});

test("資產走勢可切換資產並選擇日期，沒有紀錄時使用之前最近一筆", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-07-15T12:00:00+08:00"));
  await page.route("**/api/history/net-worth/chart", (route) =>
    route.fulfill({
      json: [
        ["2025-03-07", 1000, 900],
        ["2026-05-08", 2000, 1500],
        ["2026-05-12", 2400, 1500],
        ["2026-07-15", 3000, 2000],
      ].flatMap(([date, value, cost]) => [
        { date, netWorth: value, assetType: "stock", source: "test" },
        { date, netWorth: cost, assetType: "stock_cost", source: "test" },
        // 存款最後一筆早於股票，之後沿用前值。
        ...(date <= "2026-05-12"
          ? [{ date, netWorth: 500, assetType: "deposit", source: "bank" }]
          : []),
      ]),
    }),
  );
  await page.goto("/");
  const chart = page.getByRole("region", { name: "資產走勢", exact: true });
  const date = chart.getByLabel("選擇資產日期");
  await expect(date).toHaveValue("2026-07-15");
  await expect(chart).toContainText("已選資產合計 目前 NT$3,500");
  await expect(chart).not.toContainText("市值變化");

  const assets = chart.getByRole("button", { name: /^走勢包含的資產/ });
  await expect(assets).toContainText("全部資產");
  await assets.click();
  await page.getByRole("menuitemcheckbox", { name: "存款" }).click();
  await page.keyboard.press("Escape");
  await expect(assets).toContainText("股票/ETF");
  await expect(chart).toContainText("已選資產合計 目前 NT$3,000");
  await expect(chart).toContainText("2026/05/08 起市值變化 +NT$1,000");

  await date.fill("2026-05-10");
  await expect(date).toHaveValue("2026-05-08");
  await expect(chart).toContainText("2026/05/08 的資產合計 NT$2,000");
  await expect(chart).toContainText("2026/05/10 沒有紀錄，改顯示 2026/05/08");
  await expect(chart).toContainText("目前市值 NT$3,000 +NT$1,000（+50.0%）");
  await expect(chart).toContainText("投入成本 NT$1,500");
  await expect(chart).toContainText("未實現損益 +NT$500");

  await chart.getByRole("button", { name: "下一筆資產紀錄" }).click();
  await expect(chart).toContainText("2026/05/12 的資產合計 NT$2,400");

  // 已選日期剛好是另一類資產的末筆時，切回來仍保留。
  const toggle = (name: string) =>
    page.getByRole("menuitemcheckbox", { name }).click();
  await assets.click();
  await toggle("存款");
  await toggle("股票/ETF");
  await expect(chart).toContainText("2026/05/12 NT$500");
  await toggle("股票/ETF");
  await expect(chart).toContainText("2026/05/12 的資產合計 NT$2,900");
  await toggle("存款");
  await page.keyboard.press("Escape");

  await date.fill("2025-03-07");
  await expect(chart).toContainText("2025/03/07 的資產合計 NT$1,000");
  await expect(chart).toContainText("已切換到全部期間");

  await assets.click();
  await page.getByRole("menuitemcheckbox", { name: "全部" }).click();
  await page.keyboard.press("Escape");
  await expect(assets).toContainText("全部資產");
  await expect(chart).toContainText("2025/03/07 的資產合計 NT$1,500");

  await chart.getByRole("button", { name: "回到最新" }).click();
  await expect(chart).toContainText("已選資產合計 目前 NT$3,500");

  // 滑鼠預覽直接更新上方數字且不推動圖表，移開後恢復；已選日期不受影響。
  await assets.click();
  await toggle("存款");
  await page.keyboard.press("Escape");
  const plot = chart.locator('[data-slot="chart"]');
  await plot.scrollIntoViewIfNeeded();
  const before = (await plot.boundingBox())!;
  await expect(async () => {
    await page.mouse.move(before.x + 60, before.y + before.height / 2);
    await page.mouse.move(before.x + 62, before.y + before.height / 2);
    await expect(chart).toContainText("2025/03/07 的資產合計", {
      timeout: 500,
    });
  }).toPass();
  await expect(chart).toContainText("2025/03/07 的資產合計 NT$1,000");
  await expect(chart).toContainText("投入成本 NT$900");
  await expect(chart).toContainText("未實現損益 +NT$100");
  await expect(date).toHaveValue("2026-07-15");
  expect((await plot.boundingBox())!.y).toBe(before.y);
  await assets.hover();
  await expect(chart).toContainText("已選資產合計 目前 NT$3,000");
});

test("歷史月份按需載入，明細與分析共用月份，跨年後可回到本月", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-02-10T12:00:00+08:00"));
  await page.route("**/api/activity/bounds", (route) =>
    route.fulfill({ json: { earliestMonth: "2024-11" } }),
  );
  await page.route(isApiPath("/api/activity/search"), (route) =>
    route.fulfill({
      json: {
        items: [],
        bank: { accounts: [], transactions: [] },
        invoices: [],
        trades: [],
        nextCursor: null,
      },
    }),
  );
  const ranges: string[] = [];
  await page.route(
    (url) => url.pathname === "/api/bank",
    (route) => {
      const params = new URL(route.request().url()).searchParams;
      const from = params.get("from")!;
      const to = params.get("to")!;
      ranges.push(`${from}/${to}`);
      const transactions =
        from <= "2024-12" && to >= "2024-12"
          ? [
              {
                id: "history",
                accountId: "example",
                connectorId: "manual",
                sourceId: "demo",
                postedDate: "2024-12-12",
                amount: -1234,
                currency: "TWD",
                description: "歷史消費",
                status: "posted",
              },
            ]
          : [];
      if (transactions.length)
        transactions.push({
          ...transactions[0],
          id: "foreign",
          sourceId: "foreign",
          postedDate: "2024-11-05",
          currency: "USD",
        });
      return route.fulfill({ json: { accounts: [], transactions } });
    },
  );
  await page.goto("/#/activity");
  const picker = page.getByRole("button", { name: /選擇活動月份/ });
  const panel = page.getByRole("dialog", { name: "選擇活動月份" });
  await picker.click();
  await expect(
    panel.getByRole("button", { name: "2026 年 3 月" }),
  ).toBeDisabled();
  const previousYear = panel.getByRole("button", { name: "上一年" });
  await previousYear.click();
  await previousYear.click();
  await expect(previousYear).toBeDisabled();
  expect(ranges).toEqual(["2025-08/2026-02"]);
  await panel.getByRole("button", { name: "2024 年 12 月" }).click();
  const item = page.getByRole("button", { name: "查看 歷史消費 活動詳情" });
  await expect(item).toBeVisible();
  await page.getByRole("tab", { name: "分析", exact: true }).click();
  const trend = page.getByRole("region", { name: "現金流趨勢" });
  const range = trend.getByText("2024/10 – 2025/03");
  await expect(range).toBeVisible();
  await expect(trend.getByText(/2024\/11（USD） 缺少匯率/)).toBeVisible();
  // 支出與淨流入
  await expect(
    page
      .getByRole("region", { name: "2024 年 12 月收支" })
      .getByText("−NT$1,234"),
  ).toHaveCount(2);
  await expect(
    page.getByRole("button", { name: /100.0% NT\$1,234/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: "下個月" }).click();
  await expect(picker).toContainText("2025 年 1 月");
  await trend.getByRole("button", { name: "查看 2024 年 10 月收支" }).click();
  await expect(picker).toContainText("2024 年 10 月");
  await expect(range).toBeVisible();
  expect(ranges[1]).toBe("2024-09/2025-05");
  expect(ranges).toHaveLength(2);
  const search = page.getByLabel("搜尋所有活動");
  await page.getByRole("button", { name: "金額", exact: true }).click();
  const amount = page.getByRole("dialog", { name: "金額範圍" });
  await amount.getByRole("button", { name: "5,000 以上", exact: true }).click();
  await amount.getByLabel("最高金額").fill("4000");
  await expect(amount.getByRole("button", { name: "套用" })).toBeDisabled();
  await amount.getByLabel("最高金額").fill("6000");
  const request = page.waitForRequest(
    (req) => new URL(req.url()).searchParams.get("minAmount") === "5000",
  );
  await amount.getByRole("button", { name: "套用" }).click();
  const params = new URL((await request).url()).searchParams;
  expect(params.get("maxAmount")).toBe("6000");
  expect(params.get("cashFlowInclusion")).toBe("all");
  await page.goBack();
  await expect(range).toBeVisible();
  await page.goForward();
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "金額", exact: true }).click();
  await expect(amount.getByLabel("最低金額")).toHaveValue("5000");
  await amount.getByRole("button", { name: "關閉金額篩選" }).click();
  await page.getByRole("button", { name: "篩選", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "搜尋篩選" });
  const included = page.waitForRequest(
    (req) =>
      new URL(req.url()).searchParams.get("cashFlowInclusion") === "included",
  );
  await sheet.getByLabel("搜尋收支統計").selectOption("included");
  await included;
  await sheet.getByRole("button", { name: "查看結果" }).click();
  await expect(page.getByRole("button", { name: "計入收支 ×" })).toBeVisible();
  await page.getByRole("button", { name: "$5,000 ～ $6,000 ×" }).click();
  await page.setViewportSize(viewport);
  await search.fill("測試");
  await search.press("Enter");
  const results = page.getByRole("region", { name: "活動搜尋" });
  await expect(results).toBeVisible();
  await page.goBack();
  await expect(range).toBeVisible();
  await page.getByRole("button", { name: "上個月" }).click();
  await expect(trend.getByText("2024/09 – 2025/02")).toBeVisible();
  await page.goForward();
  await expect(results).toBeVisible();
  await page.getByRole("button", { name: "清空搜尋，返回月報" }).click();
  await expect(picker).toContainText("2024 年 9 月");
  await expect(trend.getByText("2024/09 – 2025/02")).toBeVisible();
  await trend.getByRole("button", { name: "查看 2025 年 1 月收支" }).click();
  await page.getByRole("tab", { name: "明細", exact: true }).click();
  await expect(page.getByText("沒有符合條件的活動。")).toBeVisible();
  await page.getByRole("button", { name: "上個月" }).click();
  await expect(item).toBeVisible();
  await picker.click();
  await panel.getByRole("button", { name: "回到本月" }).click();
  await expect(picker).toContainText("2026 年 2 月");
  expect(ranges).toHaveLength(3);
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
  const analysis = page.getByRole("tab", { name: "分析", exact: true });
  const transaction = page.getByRole("button", {
    name: "查看 台新卡費 活動詳情",
  });
  await expect(transaction).toBeVisible();
  await analysis.click();
  await expect(expenseSlice).toBeVisible();
  await expenseSlice.click();
  await transaction.click();
  await page
    .getByRole("checkbox", { name: "排除 台新卡費 的統計計算" })
    .click();
  const calculationDialog = page.getByRole("dialog", {
    name: "排除統計計算",
  });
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
  await page
    .getByRole("checkbox", { name: "排除 台新卡費 的統計計算" })
    .click();
  await calculationDialog.getByRole("button", { name: "確認排除" }).click();
  await expect(calculationDialog).toBeHidden();
  await expect(
    page.getByRole("checkbox", { name: "恢復 台新卡費 的統計計算" }),
  ).toBeChecked();

  // 明細預設隱藏不計入的活動，月收支列出筆數，「查看」後清單只剩已排除的活動。
  await page.getByRole("button", { name: "關閉活動明細" }).first().click();
  await expect(transaction).toBeHidden();
  // 開關可將不計入的活動併入明細，重新整理後仍保留。
  const showExcluded = page.getByRole("switch", {
    name: "顯示不計入收支的活動",
  });
  await showExcluded.click();
  await expect(transaction).toBeVisible();
  await page.reload();
  await expect(showExcluded).toBeChecked();
  await expect(transaction).toBeVisible();
  await showExcluded.click();
  await expect(transaction).toBeHidden();
  await analysis.click();
  await expect(expenseSlice).toBeHidden();
  await expect(page.getByText("另有 1 筆不計入收支")).toBeVisible();
  await page.getByRole("button", { name: "查看不計入收支的活動" }).click();
  await expect(
    page.getByRole("heading", {
      name: `${Number(month.slice(5))} 月 · 不計入`,
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: "查看 台新卡費 活動詳情" }).click();
  await page
    .getByRole("checkbox", { name: "恢復 台新卡費 的統計計算" })
    .click();
  await page.getByRole("button", { name: "關閉活動明細" }).first().click();
  await analysis.click();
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
            accountName: "信用卡 · 1234",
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
  // 從月收支提示只列出未配對發票，配對後提示消失。
  const unmatched = page.getByText("支出含 1 筆未配對發票，共 NT$120");
  await expect(unmatched).toBeVisible();
  await page.getByRole("button", { name: "查看未配對發票" }).click();
  await expect(
    page.getByRole("button", { name: "查看 測試飲料店 活動詳情" }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "查看 合成發票商店 活動詳情" })
    .click();
  await expect(page.getByText("測試品項", { exact: true })).toBeVisible();
  await expect(page.getByText("尚未找到銀行／信用卡交易")).toBeVisible();
  await page.getByRole("button", { name: "配對交易" }).click();
  await page
    .getByRole("button", {
      name: /^測試飲料店 測試銀行/,
    })
    .click();
  await page.getByRole("button", { name: "下一步" }).click();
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
  await expect(unmatched).toHaveCount(0);
  expect(summaryPrefix).toBe("測試飲料");
  await page.reload();
  await expect(
    page.getByRole("button", { name: "查看 測試飲料分店 活動詳情" }),
  ).toContainText("已配對發票");
  const mappedActivityRow = page.getByRole("button", {
    name: "查看 測試飲料店 活動詳情",
  });
  await expect(mappedActivityRow).toContainText("測試銀行 · 1234");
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

test("即將付款依期限列出卡費、貸款與非刷卡定期支出，隱藏金額包含明細", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const asOfAt = "2026-12-25T12:00:00+08:00";
  await page.clock.install({ time: new Date(asOfAt) });
  const base = {
    connectorId: "test",
    currency: "TWD",
    asOfAt,
    institutionName: "測試銀行",
  };
  const accounts = [
    {
      ...base,
      id: "card",
      accountType: "credit",
      balance: -5000,
      paymentAccountId: "cash",
    },
    { ...base, id: "cash", accountType: "deposit", balance: 3000 },
    {
      ...base,
      id: "loan",
      accountType: "loan",
      loanPaymentAmount: 1500,
      paymentDueDate: "2027-01-05",
      paymentAccountId: "cash",
    },
    {
      ...base,
      id: "unknown",
      accountType: "credit",
      balance: -2100,
      paymentAccountId: "reserve",
      institutionName: "範例銀行",
    },
    { ...base, id: "reserve", accountType: "deposit", balance: 2100 },
  ].map((account) => ({ ...account, sourceId: account.id }));
  await page.route(
    (url) => url.pathname === "/api/bank",
    (route) => route.fulfill({ json: { accounts, transactions: [] } }),
  );
  await page.route(isApiPath("/api/bank/accounts"), (route) =>
    route.fulfill({ json: accounts }),
  );
  await page.route(isApiPath("/api/bank/bills"), (route) =>
    route.fulfill({
      json: [
        {
          ...base,
          id: "bill-card",
          accountId: "card",
          billingPeriod: "2026-12",
          paymentDueDate: "2027-01-04",
          isPaid: 0,
          statementAmount: 5000,
          paidAmount: 1000,
        },
        {
          ...base,
          id: "bill-unknown",
          accountId: "unknown",
          billingPeriod: "2026-12",
          paymentDueDate: "2026-12-31",
          isPaid: 0,
          statementAmount: 2100,
          paidAmount: null,
        },
      ],
    }),
  );
  await page.route("**/api/activity/recurring-expenses", (route) =>
    route.fulfill({
      json: {
        preferences: {},
        active: ["card", "cash"].map((id, i) => ({
          key: id,
          accountId: id,
          name: i ? "管理費" : "刷卡訂閱",
          next: "2026-12-25",
          kind: "生活帳單",
          currency: "TWD",
          amount: 200,
          variable: false,
          interval: 1,
        })),
      },
    }),
  );
  await page.goto("/#/overview");
  const panel = page.getByRole("region", { name: "即將付款" });
  const rows = panel.locator("summary");
  await expect(rows).toHaveText([
    /今天.*管理費/,
    /範例銀行信用卡/,
    /01\/04.*測試銀行信用卡/,
  ]);
  await expect(rows.filter({ hasText: "扣款帳戶預估差 NT$1,200" })).toHaveCount(
    2,
  );
  await expect(rows.nth(0)).toContainText("NT$200");
  await expect(rows.nth(1)).toContainText("扣款帳戶餘額足夠");
  await expect(rows.nth(1)).toContainText("NT$2,100");
  await expect(rows.nth(2)).toContainText("NT$4,000");
  await panel.getByText("範例銀行信用卡").click();
  await expect(panel.getByText(/帳單金額 NT\$2,100/)).toBeVisible();
  await expect(panel.getByText("已繳金額未知，按全額估算")).toBeVisible();
  await panel.getByText("測試銀行信用卡").click();
  await expect(panel.getByText(/剩餘應繳 NT\$4,000/)).toBeVisible();
  await expect(
    panel.getByText(/本期帳單 NT\$5,000 · 已繳 NT\$1,000/),
  ).toBeVisible();
  await page.getByRole("button", { name: "隱藏金額" }).click();
  await expect(panel).not.toContainText("NT$");
  await expect(panel.getByRole("button", { name: "管理定期支出" })).toHaveCount(
    0,
  );
  await panel
    .locator("details")
    .filter({ hasText: "測試銀行信用卡" })
    .getByRole("button", { name: "查看信用卡帳單" })
    .click();
  await expect(page.locator(":focus")).toContainText("2026-12");
  await page.goBack();
  await page.getByRole("button", { name: "顯示金額" }).click();
  await page.clock.fastForward(24 * 60 * 60 * 1000);
  await expect(panel.getByText("扣款帳戶差 NT$2,500")).toHaveCount(2);
  await panel.getByText("測試銀行貸款").click();
  await panel.getByRole("button", { name: "查看貸款明細" }).click();
  await expect(page.locator(":focus")).toContainText("貸款帳戶");
});

test("定期支出可查看扣款、保留名稱及復原取消決定", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.clock.install({ time: new Date("2026-06-10T12:00:00+08:00") });
  const key = JSON.stringify(["test", "TWD", "測試影音"]);
  const preferences: Record<string, Record<string, unknown>> = {};
  const items = ["測試影音", "測試月刊"].map((name, index) => ({
    key: JSON.stringify(["test", "TWD", name]),
    name,
    kind: "訂閱服務",
    currency: "TWD",
    interval: 1,
    amount: 220,
    stopped: index === 1,
    priceChanged: false,
    variable: false,
    duplicate: index === 0,
    additionalCharges: index
      ? []
      : [{ date: "2026-05-06", amount: 220, pending: false }],
    next: index ? "2026-04-04" : "2026-07-04",
    history: [6, 5, 4].map((m) => ({
      date: "2026-0" + (m - index * 3) + "-04",
      amount: 220,
      pending: false,
    })),
  }));
  let manual: (typeof items)[number] | undefined;
  await page.route("**/api/activity/recurring-expenses/manual", (route) => {
    const input = route.request().postDataJSON();
    expect(input).toMatchObject({
      amount: 12000,
      interval: 12,
      next: "2027-03-15",
      accountId: null,
    });
    manual = {
      ...input,
      currency: "TWD",
      key: "test-manual",
      manual: true,
      history: [],
    };
    return route.fulfill({ json: { id: "test-manual" } });
  });
  await page.route(
    "**/api/activity/recurring-expenses/manual/test-manual",
    (route) => {
      if (route.request().method() === "PUT") {
        const input = route.request().postDataJSON();
        expect(input).toMatchObject({
          amount: 9600,
          interval: 12,
          next: "2027-03-15",
        });
        manual = { ...manual, ...input };
        return route.fulfill({ json: { id: "test-manual" } });
      }
      expect(route.request().method()).toBe("DELETE");
      manual = undefined;
      return route.fulfill({ json: { ok: true } });
    },
  );
  let analyzedAt = "2026-06-09T04:00:00Z";
  await page.route(
    /\/api\/activity\/recurring-expenses(\/analyze)?$/,
    (route) => {
      if (
        route.request().method() === "POST" &&
        route.request().url().endsWith("/analyze")
      )
        analyzedAt = "2026-06-10T04:00:00Z";
      const active = preferences[key]?.excluded ? [] : [items[0]];
      const paused = preferences[items[1].key]?.cancelledAt ? [] : [items[1]];
      const suggestions = [];
      if (manual) {
        if (preferences[key]?.manualId === manual.key) {
          active[0] = Object.assign(
            { ...items[0] },
            {
              mergedKey: manual.key,
              originalName: items[0].name,
              name: manual.name,
              kind: manual.kind,
            },
          );
        } else {
          active.push(manual);
          if (preferences[key]?.distinctId !== manual.key)
            suggestions.push({ manualKey: manual.key, autoKey: key });
        }
      }
      const monthly = active.reduce(
        (sum, row) => sum + row.amount / row.interval,
        0,
      );
      return route.fulfill({
        json: {
          analyzedAt,
          today: "2026-06-10",
          preferences,
          suggestions,
          active,
          paused,
          excluded: items.filter(
            (item) =>
              !active.some((row) => row.key === item.key) &&
              !paused.includes(item),
          ),
          monthly,
          totals: { 訂閱服務: monthly, 固定轉帳: 0, 生活帳單: 0 },
          count: 0,
          remaining: 0,
          missing: [],
        },
      });
    },
  );
  await page.route("**/api/activity/recurring-preferences", (route) => {
    const update = route.request().postDataJSON();
    if (!update.onlyIfMissing || !preferences[update.key])
      preferences[update.key] = {
        ...preferences[update.key],
        ...update.changes,
      };
    return route.fulfill({ json: { ok: true } });
  });
  await page.addInitScript(
    ({ key }) =>
      localStorage.setItem(
        "activity.recurring.v1",
        JSON.stringify({ [key]: { name: "舊版名稱" } }),
      ),
    { key },
  );
  await page.goto("/#/activity");
  const openRecurring = page.getByRole("button", {
    name: "定期支出",
    exact: true,
  });
  await page.getByRole("button", { name: "上個月" }).click();
  await page.getByRole("tab", { name: "分析" }).click();
  await openRecurring.click();
  await page.getByRole("button", { name: "返回活動" }).click();
  await expect(page.getByRole("tab", { name: "分析" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(
    page.getByRole("button", { name: /選擇活動月份/ }),
  ).toContainText("2026 年 5 月");
  await openRecurring.click();
  const panel = page.getByRole("region", { name: "定期支出" });
  await expect(
    page.locator('time[datetime="2026-06-09T04:00:00Z"]'),
  ).toBeVisible();
  await page.getByRole("button", { name: "重新分析" }).click();
  await expect(
    page.locator('time[datetime="2026-06-10T04:00:00Z"]'),
  ).toBeVisible();
  const dialog = page.getByRole("dialog");
  await panel.getByRole("button", { name: /測試月刊/ }).click();
  await expect(dialog.getByLabel("定期支出名稱")).toHaveValue("測試月刊");
  await dialog.getByLabel("定期支出名稱").fill("暫時修改");
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(dialog).toBeHidden();
  await panel.getByRole("button", { name: /測試月刊/ }).click();
  await expect(dialog.getByLabel("定期支出名稱")).toHaveValue("測試月刊");
  await dialog.getByText("確認已取消").click();
  await expect(dialog).toBeHidden();
  await panel.getByRole("button", { name: /舊版名稱/ }).click();
  await expect(dialog.getByText("扣款紀錄 · 3 期，共 4 筆")).toBeVisible();
  await expect(dialog.locator("time")).toHaveText([
    "2026-06-04",
    "2026-05-06",
    "2026-05-04",
    "2026-04-04",
  ]);
  await expect(dialog.getByText("自動偵測", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(panel.getByRole("button", { name: /舊版名稱/ })).toBeFocused();
  await panel.getByRole("button", { name: /舊版名稱/ }).click();
  await expect(
    page.getByLabel(/每期金額|週期|下次扣款日|扣款帳戶/),
  ).toHaveCount(0);
  await page.getByLabel("定期支出名稱").fill("測試串流");
  await page.getByText("儲存變更", { exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(panel.getByRole("button", { name: /測試串流/ })).toBeVisible();
  await page.reload();
  await expect(panel.getByRole("button", { name: /測試串流/ })).toBeVisible();
  await panel.getByText(/已取消或排除/).click();
  await panel.getByText("復原").click();
  await expect(panel.getByText(/扣款待確認/)).toBeVisible();
  await panel.getByRole("button", { name: /測試串流/ }).click();
  await dialog.getByText("排除這項支出").click();
  await expect(panel.getByText("全年預估 $0")).toBeVisible();
  await panel.getByText(/已取消或排除/).click();
  await panel.getByText("復原").click();
  await expect(panel.getByText("全年預估 $2,640")).toBeVisible();
  await page.route(isApiPath("/api/activity/search"), (route) =>
    route.fulfill({
      json: { items: [], bank: { transactions: [] }, nextCursor: null },
    }),
  );
  await page.getByRole("button", { name: "＋ 新增" }).click();
  await page.getByRole("button", { name: "自行輸入" }).click();
  await page.getByLabel("定期支出名稱").fill("虛構年費");
  await expect(page.getByLabel("幣別")).toHaveCount(0);
  await page.getByLabel("每期金額（$）").fill("12000");
  await page.getByLabel("週期").selectOption({ label: "每年" });
  await page.getByLabel("下次扣款日").fill("2027-03-15");
  await page.getByRole("button", { name: "新增支出", exact: true }).click();
  await expect(panel.getByText("全年預估 $14,640")).toBeVisible();
  await panel.getByText("合併為一筆").click();
  await expect(panel.getByText("全年預估 $2,640")).toBeVisible();
  await panel.getByRole("button", { name: /虛構年費.*已合併/ }).click();
  await expect(dialog.getByText(/每月.*220.*2026-07-04/)).toBeVisible();
  await expect(dialog.getByText(/扣款紀錄 · 3 期/)).toBeVisible();
  await dialog.getByText("解除合併").click();
  await expect(panel.getByText("全年預估 $14,640")).toBeVisible();
  await panel.getByText("是不同支出").click();
  const notice = page
    .getByRole("status")
    .filter({ hasText: "已標記為不同支出" });
  await notice.getByRole("button", { name: "復原" }).click();
  await expect(panel.getByText("合併為一筆")).toBeVisible();
  await expect(notice).toBeHidden();
  await panel.getByText("是不同支出").click();
  await expect(panel.getByText("可能重複的定期支出")).toHaveCount(0);
  await panel.getByRole("button", { name: /虛構年費/ }).click();
  await expect(dialog.getByText(/每年.*12,000.*2027-03-15/)).toBeVisible();
  const amount = dialog.getByLabel("每期金額（$）");
  const save = dialog.getByRole("button", { name: "儲存變更" });
  await expect(amount).toHaveValue("12000");
  await expect(save).toBeDisabled();
  const name = dialog.getByLabel("定期支出名稱");
  await expect(name).toHaveValue("虛構年費");
  await name.fill("閱讀訂閱");
  await dialog.getByLabel("週期").selectOption({ label: "每月" });
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await panel.getByRole("button", { name: /虛構年費/ }).click();
  await expect(dialog.getByLabel("週期")).toHaveValue("12");
  await amount.fill("9600");
  await save.click();
  await expect(panel.getByText("全年預估 $12,240")).toBeVisible();
  await panel.getByRole("button", { name: /虛構年費/ }).click();
  await expect(amount).toHaveValue("9600");
  await dialog.getByRole("button", { name: "刪除支出" }).click();
  await dialog.getByRole("button", { name: "確認刪除" }).click();
  await expect(panel.getByText("全年預估 $2,640")).toBeVisible();
  await page.goto("/#/overview");
  const summary = page.getByRole("button", { name: "管理定期支出" });
  const payments = page.getByRole("region", { name: "即將付款" });
  await expect(payments.getByText("10 天內沒有即將付款的項目。")).toBeVisible();
  await page.clock.fastForward(14 * 24 * 60 * 60 * 1000);
  await expect(summary).toBeHidden();
  await payments.getByText("測試影音").click();
  await summary.click();
  await expect(page.getByRole("button", { name: "返回總覽" })).toBeVisible();
  await expect(panel).toBeVisible();
  await page.goBack();
  await expect(summary).toBeVisible();
});

test("從活動明細建立定期支出，月底依週期調整且可回看原扣款", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const today = "2026-01-31";
  await page.clock.setFixedTime(new Date(today + "T12:00:00+08:00"));
  const transaction = {
    id: "first",
    accountId: "example",
    connectorId: "fixture",
    sourceId: "first",
    postedDate: today,
    amount: -300,
    currency: "TWD",
    description: "虛構月刊",
    status: "posted",
  };
  await page.route(
    (url) => url.pathname === "/api/bank",
    (route) =>
      route.fulfill({ json: { accounts: [], transactions: [transaction] } }),
  );
  let saved: Record<string, unknown> | undefined;
  const path = "/api/activity/recurring-expenses";
  await page.route("**" + path, (route) =>
    route.fulfill({
      json: {
        today,
        paused: [],
        excluded: [],
        active: saved
          ? [
              {
                ...saved,
                key: "plan",
                manual: true,
                currency: "TWD",
                anchor: today,
                next: "2026-04-30",
                history: [
                  {
                    transactionId: "first",
                    date: today,
                    amount: 300,
                    pending: false,
                  },
                ],
              },
            ]
          : [],
      },
    }),
  );
  await page.route("**" + path + "/manual", (route) => {
    saved = route.request().postDataJSON();
    return route.fulfill({ json: { id: "plan" } });
  });
  await page.goto("/#/activity");
  await page.getByRole("button", { name: "查看 虛構月刊 活動詳情" }).click();
  await page.getByRole("button", { name: "設為定期支出" }).click();
  const dialog = page.getByRole("dialog", { name: "新增定期支出" });
  await expect(dialog.getByLabel(/扣款帳戶/)).toHaveCount(0);
  await expect(dialog.getByLabel("下次扣款日")).toHaveCount(0);
  await expect(dialog.getByText("預計扣款 2026-02-28")).toBeVisible();
  const name = dialog.getByLabel("定期支出名稱");
  await expect(name).toHaveValue("虛構月刊");
  await name.fill("閱讀訂閱");
  await dialog.getByLabel("週期").selectOption({ label: "每季" });
  await expect(dialog.getByText("預計扣款 2026-04-30")).toBeVisible();
  await dialog.getByRole("button", { name: "新增支出" }).click();
  await expect(page.getByText("閱讀訂閱", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "查看定期支出" }).click();
  expect(saved).toMatchObject({
    transactionId: "first",
    name: "閱讀訂閱",
    accountId: "example",
    amount: 300,
    interval: 3,
    kind: "訂閱服務",
    next: today,
  });
  await expect(page.getByText("扣款紀錄 · 1 期")).toBeVisible();
  const editor = page.getByRole("dialog");
  await expect(editor.getByLabel("下次扣款日")).toHaveCount(0);
  await editor.getByLabel("週期").selectOption({ label: "每月" });
  await expect(editor.getByText("預計扣款 2026-02-28")).toBeVisible();
  await expect(page.getByLabel(/扣款帳戶/)).toHaveCount(0);
});

test("定期支出新增可跨月選擇交易、返回重選或自行輸入", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const today = "2026-03-01";
  const path = "/api/activity/recurring-expenses";
  let saved: Record<string, unknown> | undefined;
  await page.route("**" + path, (route) =>
    route.fulfill({
      json: {
        today,
        analyzedAt: today + "T00:00:00Z",
        paused: [],
        excluded: [],
        missing: [],
        preferences: {},
        active: [
          {
            key: "existing",
            name: "已追蹤",
            kind: "訂閱服務",
            next: today,
            interval: 1,
            amount: 100,
            currency: "TWD",
            history: [
              { transactionId: "linked", amount: 100, date: "2026-02-01" },
            ],
          },
        ],
        monthly: 100,
        remaining: 100,
        count: 1,
        totals: { 訂閱服務: 100, 固定轉帳: 0, 生活帳單: 0 },
      },
    }),
  );
  await page.route("**" + path + "/manual", (route) => {
    saved = route.request().postDataJSON();
    return route.fulfill({ json: { id: "new" } });
  });
  await page.route(isApiPath("/api/activity/search"), (route) => {
    const p = new URL(route.request().url()).searchParams;
    const recent = !p.get("q") && !p.has("minAmount") && !p.has("cursor");
    const id = recent ? "linked" : "older";
    const match =
      p.get("recurringOnly") === "1" &&
      (recent ||
        p.has("cursor") ||
        p.get("q") === "月刊" ||
        (p.get("minAmount") === "1200" && p.get("maxAmount") === "1200"));
    const title = recent ? "已追蹤" : "測試月刊";
    const date = recent ? "2026-02-01" : "2026-01-31";
    return route.fulfill({
      json: {
        items: match
          ? [{ transactionId: id, source: "card", date, title }]
          : [],
        bank: {
          transactions: [
            {
              id,
              accountId: "sample",
              amount: recent ? -100 : -1200,
              currency: "TWD",
            },
          ],
        },
        nextCursor: recent ? "older" : null,
      },
    });
  });
  await page.goto("/#/activity/recurring");
  await page.getByRole("button", { name: "＋ 新增" }).click();
  const dialog = page.getByRole("dialog", { name: "新增定期支出" });
  await expect(
    dialog.getByRole("button", { name: /已設為定期支出/ }),
  ).toBeDisabled();
  const row = dialog.getByRole("button", { name: /測試月刊/ });
  const search = dialog.getByRole("searchbox");
  await search.fill("月刊");
  await row.click();
  await expect(dialog.getByLabel("定期支出名稱")).toHaveValue("測試月刊");
  await dialog.getByRole("button", { name: "返回選擇支出" }).click();
  await expect(search).toHaveValue("月刊");
  await dialog.getByRole("button", { name: "自行輸入" }).click();
  await expect(dialog.getByLabel("定期支出名稱")).toHaveValue("");
  await expect(dialog.getByLabel(/扣款帳戶/)).toHaveCount(0);
  await dialog.getByRole("button", { name: "返回選擇支出" }).click();
  await search.fill("1,200");
  await row.click();
  await dialog.getByRole("button", { name: "新增支出" }).click();
  await expect(dialog).toBeHidden();
  expect(saved).toMatchObject({
    transactionId: "older",
    accountId: "sample",
    amount: 1200,
    name: "測試月刊",
  });
});
