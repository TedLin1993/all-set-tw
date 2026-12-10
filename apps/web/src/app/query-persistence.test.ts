import { QueryClient, QueryObserver } from "@tanstack/svelte-query";
import { describe, expect, it, vi } from "vitest";
import {
  createQueryPersistence,
  shouldPersistQueryKey,
  type PersistedCacheSnapshot,
  type QueryPersistenceStorage,
} from "./query-persistence";

function createMemoryStorage(
  initial: PersistedCacheSnapshot | null = null,
): QueryPersistenceStorage & { current: PersistedCacheSnapshot | null } {
  const store = {
    current: initial,
    async read() {
      return store.current;
    },
    async write(snapshot: PersistedCacheSnapshot) {
      store.current = snapshot;
    },
    async clear() {
      store.current = null;
    },
  };
  return store;
}

describe("Query 本地持久化快取", () => {
  it("只持久化允許的查詢前綴，排除敏感設定與即時權限查詢", async () => {
    const queryClient = new QueryClient();
    const storage = createMemoryStorage();
    const persistence = createQueryPersistence(queryClient, {
      storage,
      now: () => 1_000_000,
      saveDebounceMs: 0,
    });
    const stop = persistence.start();
    await persistence.whenHydrated();

    queryClient.setQueryData(["bank"], { accounts: [{ id: "a1" }] });
    queryClient.setQueryData(["connector-settings", "ctbc"], {
      configured: true,
    });
    queryClient.setQueryData(["mcp-auth-status"], { state: "ready" });

    await persistence.flush();
    stop();

    expect(shouldPersistQueryKey(["bank"])).toBe(true);
    expect(shouldPersistQueryKey(["connector-settings", "ctbc"])).toBe(false);
    expect(shouldPersistQueryKey(["mcp-auth-status"])).toBe(false);
    expect(storage.current?.entries.map((entry) => entry.queryKey)).toEqual([
      ["bank"],
    ]);
  });

  it("還原快取時標記為過期以觸發背景更新，且不覆寫已取得的較新資料", async () => {
    const now = 2_000_000;
    const storage = createMemoryStorage({
      schemaVersion: 1,
      demoMode: false,
      savedAt: now - 5_000,
      entries: [
        {
          queryKey: ["bank"],
          queryHash: '["bank"]',
          data: { accounts: [{ id: "cached" }] },
          dataUpdatedAt: now - 5_000,
        },
        {
          queryKey: ["investments"],
          queryHash: '["investments"]',
          data: [{ id: "stale-holding" }],
          dataUpdatedAt: now - 10_000,
        },
      ],
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: 30_000 } },
    });
    queryClient.setQueryData(["investments"], [{ id: "live-holding" }], {
      updatedAt: now - 1_000,
    });

    const persistence = createQueryPersistence(queryClient, {
      storage,
      now: () => now,
      staleOffsetMs: 60_000,
    });
    const stop = persistence.start();
    await persistence.whenHydrated();
    stop();

    const bankQuery = queryClient
      .getQueryCache()
      .find({ queryKey: ["bank"], exact: true });
    expect(bankQuery?.state.data).toEqual({ accounts: [{ id: "cached" }] });
    expect(bankQuery?.state.dataUpdatedAt).toBe(now - 60_000);
    expect(queryClient.getQueryData(["investments"])).toEqual([
      { id: "live-holding" },
    ]);
  });

  it("背景查詢失敗時保留有效離線資料，且未確認 runtime 前不覆寫原 demoMode 標記", async () => {
    const now = 2_500_000;
    const storage = createMemoryStorage({
      schemaVersion: 1,
      demoMode: true,
      savedAt: now - 5_000,
      entries: [
        {
          queryKey: ["bank"],
          queryHash: '["bank"]',
          data: { accounts: [{ id: "offline-account" }] },
          dataUpdatedAt: now - 5_000,
        },
      ],
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const persistence = createQueryPersistence(queryClient, {
      storage,
      now: () => now,
      saveDebounceMs: 0,
    });
    const stop = persistence.start();
    await persistence.whenHydrated();

    // 模擬背景重抓失敗（保留舊 data 但 status 轉為 error）
    await queryClient
      .fetchQuery({
        queryKey: ["bank"],
        queryFn: async () => {
          throw new Error("401 unauthorized");
        },
      })
      .catch(() => {});
    // 另一個查詢成功觸發存檔，此時尚未呼叫 reconcileDemoMode
    queryClient.setQueryData(["releases"], [{ version: "1.9.4" }]);
    await persistence.flush();
    stop();

    expect(storage.current?.demoMode).toBe(true);
    expect(storage.current?.entries.map((entry) => entry.queryKey)).toEqual([
      ["bank"],
      ["releases"],
    ]);
  });

  it("Demo 模式與快取來源不符時清除舊模式快取並讓作用中 observer 重新查詢", async () => {
    const now = Date.now();
    const storage = createMemoryStorage({
      schemaVersion: 1,
      demoMode: true,
      savedAt: now - 5_000,
      entries: [
        {
          queryKey: ["bank"],
          queryHash: '["bank"]',
          data: { accounts: [{ id: "demo-account" }] },
          dataUpdatedAt: now - 5_000,
        },
        {
          queryKey: ["investments"],
          queryHash: '["investments"]',
          data: [{ id: "demo-holding" }],
          dataUpdatedAt: now - 5_000,
        },
      ],
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    });
    const persistence = createQueryPersistence(queryClient, {
      storage,
      now: () => now,
    });
    const stop = persistence.start();
    await persistence.whenHydrated();

    // investments 已取得較新即時資料，模式切換後應保留
    queryClient.setQueryData(["investments"], [{ id: "live-holding" }], {
      updatedAt: now,
    });

    // 模擬首頁已掛載 observer 且初次真實請求尚未完成（仍在 in-flight）
    let callCount = 0;
    const queryFn = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        await new Promise(() => {});
      }
      return { accounts: [{ id: "real-account" }] };
    });
    const observer = new QueryObserver(queryClient, {
      queryKey: ["bank"],
      queryFn,
      enabled: true,
    });
    const unsubscribeObserver = observer.subscribe(() => {});
    expect(observer.getCurrentResult().data).toEqual({
      accounts: [{ id: "demo-account" }],
    });

    await persistence.reconcileDemoMode(false);
    const currentResult = observer.getCurrentResult();
    unsubscribeObserver();
    stop();

    expect(storage.current).toBeNull();
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(currentResult.data).toEqual({
      accounts: [{ id: "real-account" }],
    });
    expect(queryClient.getQueryData(["investments"])).toEqual([
      { id: "live-holding" },
    ]);
  });
});
