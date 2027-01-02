import { QueryClient } from "@tanstack/svelte-query";
import { describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/shared/api/query-keys";
import { createAppBadgeSync } from "./app-badge";

describe("PWA App Icon 紅點（Badging API）", () => {
  it("合計待處理同步與 3 天內待繳提醒，Demo 模式自動清除紅點", () => {
    const queryClient = new QueryClient();
    let demoMode = false;
    const setBadge = vi.fn();
    const now = () => new Date("2026-12-10T02:00:00.000Z");

    const badgeSync = createAppBadgeSync(queryClient, {
      isDemoMode: () => demoMode,
      setBadge,
      now,
    });
    const stop = badgeSync.start();

    queryClient.setQueryData(queryKeys.syncJobs, [
      {
        id: "j1",
        connectorId: "esun",
        scope: "all",
        configured: true,
        enabled: true,
        running: false,
        lastStatus: "needs_user_action",
        lastSuccessAt: "2026-12-09T00:00:00.000Z",
      },
      {
        id: "j2",
        connectorId: "cathaybk",
        scope: "all",
        configured: true,
        enabled: true,
        running: false,
        lastStatus: "success",
        lastSuccessAt: "2026-12-10T00:00:00.000Z",
      },
      {
        // 官方維護不需要使用者處理，不計入紅點。
        id: "j3",
        connectorId: "taishin",
        scope: "all",
        configured: true,
        enabled: true,
        running: false,
        lastStatus: "failed",
        lastErrorCode: "SOURCE_MAINTENANCE",
        lastSuccessAt: "2026-12-09T00:00:00.000Z",
      },
    ]);
    expect(setBadge).toHaveBeenLastCalledWith(1);

    queryClient.setQueryData(queryKeys.bankAccounts, [
      {
        id: "card-1",
        connectorId: "esun",
        sourceId: "card-source-1",
        institutionName: "測試銀行",
        accountName: "信用卡",
        accountType: "credit",
        currency: "TWD",
        balance: -5000,
        paymentDueDate: "2026-12-11",
        updatedAt: "2026-12-10T00:00:00.000Z",
      },
    ]);
    queryClient.setQueryData(queryKeys.bills, [
      {
        id: "bill-1",
        connectorId: "esun",
        accountId: "card-1",
        sourceId: "bill-source-1",
        currency: "TWD",
        paymentDueDate: "2026-12-11",
        statementBalance: 5000,
        paidAmount: 0,
        paymentStatus: "unpaid",
      },
    ]);
    expect(setBadge).toHaveBeenLastCalledWith(2);

    demoMode = true;
    badgeSync.sync();
    expect(setBadge).toHaveBeenLastCalledWith(0);

    stop();
  });

  it("依 dataUpdatedAt 選用較新的帳戶快取，不被舊的 bankAccounts 空陣列蓋過", () => {
    const queryClient = new QueryClient();
    const setBadge = vi.fn();
    const now = () => new Date("2026-12-10T02:00:00.000Z");

    const badgeSync = createAppBadgeSync(queryClient, {
      isDemoMode: () => false,
      setBadge,
      now,
    });
    const stop = badgeSync.start();

    queryClient.setQueryData(queryKeys.bankAccounts, [], { updatedAt: 1_000 });
    queryClient.setQueryData(
      queryKeys.bills,
      [
        {
          id: "bill-1",
          connectorId: "esun",
          accountId: "card-1",
          sourceId: "bill-source-1",
          currency: "TWD",
          paymentDueDate: "2026-12-11",
          statementBalance: 5000,
          paidAmount: 0,
          paymentStatus: "unpaid",
        },
      ],
      { updatedAt: 1_000 },
    );
    expect(setBadge).toHaveBeenLastCalledWith(0);

    queryClient.setQueryData(
      queryKeys.bankRange("2026-12-01", "2026-12-31"),
      {
        accounts: [
          {
            id: "card-1",
            connectorId: "esun",
            sourceId: "card-source-1",
            institutionName: "測試銀行",
            accountName: "信用卡",
            accountType: "credit",
            currency: "TWD",
            balance: -5000,
            paymentDueDate: "2026-12-11",
            updatedAt: "2026-12-10T00:00:00.000Z",
          },
        ],
        transactions: [],
      },
      { updatedAt: 2_000 },
    );
    expect(setBadge).toHaveBeenLastCalledWith(1);

    stop();
  });

  it("背景重抓帳戶失敗進入 error 狀態時仍保留有效快取的繳款提醒紅點", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const setBadge = vi.fn();
    const now = () => new Date("2026-12-10T02:00:00.000Z");

    const badgeSync = createAppBadgeSync(queryClient, {
      isDemoMode: () => false,
      setBadge,
      now,
    });
    const stop = badgeSync.start();

    queryClient.setQueryData(queryKeys.syncJobs, []);
    queryClient.setQueryData(queryKeys.bankAccounts, [
      {
        id: "card-1",
        connectorId: "esun",
        sourceId: "card-source-1",
        institutionName: "測試銀行",
        accountName: "信用卡",
        accountType: "credit",
        currency: "TWD",
        balance: -5000,
        paymentDueDate: "2026-12-11",
        updatedAt: "2026-12-10T00:00:00.000Z",
      },
    ]);
    queryClient.setQueryData(queryKeys.bills, [
      {
        id: "bill-1",
        connectorId: "esun",
        accountId: "card-1",
        sourceId: "bill-source-1",
        currency: "TWD",
        paymentDueDate: "2026-12-11",
        statementBalance: 5000,
        paidAmount: 0,
        paymentStatus: "unpaid",
      },
    ]);
    expect(setBadge).toHaveBeenLastCalledWith(1);

    await queryClient
      .fetchQuery({
        queryKey: queryKeys.bankAccounts,
        queryFn: async () => {
          throw new Error("offline");
        },
      })
      .catch(() => {});

    expect(setBadge).toHaveBeenLastCalledWith(1);

    stop();
  });
});
