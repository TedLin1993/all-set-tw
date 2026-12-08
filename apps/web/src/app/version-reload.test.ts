import { describe, expect, it, vi } from "vitest";
import { createVersionReload, fetchServerBuiltAt } from "./version-reload";

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

describe("自動偵測新版本重載", () => {
  it("伺服器建置時間不同時自動重載，相同時不重載", async () => {
    const reload = vi.fn();
    const storage = createMemoryStorage();
    let serverBuiltAt = "2026-12-08T01:00:00.000Z";
    let now = 1_000_000;

    const controller = createVersionReload({
      currentBuiltAt: "2026-12-08T01:00:00.000Z",
      fetchServerBuiltAt: async () => serverBuiltAt,
      storage,
      reload,
      now: () => now,
      canReload: () => true,
    });

    await expect(controller.check()).resolves.toBe(false);
    expect(reload).not.toHaveBeenCalled();

    serverBuiltAt = "2026-12-08T02:00:00.000Z";
    now += 20_000;
    await expect(controller.check()).resolves.toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("操作中先暫緩，待閒置切頁或留在同頁閒置時自動補重載", async () => {
    const reload = vi.fn();
    const storage = createMemoryStorage();
    let busy = true;

    const controller = createVersionReload({
      currentBuiltAt: "2026-12-08T01:00:00.000Z",
      fetchServerBuiltAt: async () => "2026-12-08T02:00:00.000Z",
      isBusy: () => busy,
      canReload: () => true,
      storage,
      reload,
      now: () => 1_000_000,
    });

    await expect(controller.check()).resolves.toBe(false);
    expect(reload).not.toHaveBeenCalled();

    busy = false;
    expect(controller.flushPending()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    const idleReload = vi.fn();
    let blocked = true;
    const stop = createVersionReload({
      currentBuiltAt: "2026-12-08T01:00:00.000Z",
      fetchServerBuiltAt: async () => "2026-12-08T03:00:00.000Z",
      canReload: () => !blocked,
      storage: createMemoryStorage(),
      reload: idleReload,
      now: () => 2_000_000,
      pendingRetryIntervalMs: 1_000,
    }).start();
    try {
      await vi.advanceTimersByTimeAsync(1_500);
      expect(idleReload).not.toHaveBeenCalled();

      blocked = false;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(idleReload).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("同一個目標版本或儲存不可用時防止無限重整迴圈", async () => {
    const reload = vi.fn();
    const storage = createMemoryStorage();
    let now = 1_000_000;

    const first = createVersionReload({
      currentBuiltAt: "2026-12-08T01:00:00.000Z",
      fetchServerBuiltAt: async () => "2026-12-08T02:00:00.000Z",
      storage,
      reload,
      now: () => now,
      canReload: () => true,
    });
    await expect(first.check()).resolves.toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    // 即使過了冷卻時間，若重載後仍回到舊版且目標相同，不再重複重載。
    now += 120_000;
    const second = createVersionReload({
      currentBuiltAt: "2026-12-08T01:00:00.000Z",
      fetchServerBuiltAt: async () => "2026-12-08T02:00:00.000Z",
      storage,
      reload,
      now: () => now,
      canReload: () => true,
    });
    await expect(second.check()).resolves.toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    const blockedStorage = createVersionReload({
      currentBuiltAt: "2026-12-08T01:00:00.000Z",
      fetchServerBuiltAt: async () => "2026-12-08T03:00:00.000Z",
      storage: null,
      reload,
      now: () => now,
      canReload: () => true,
    });
    await expect(blockedStorage.check()).resolves.toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("讀取 version.json 遇到 Access 轉址、非 2xx 或異常格式時安全略過", async () => {
    const opaqueRedirect = {
      ok: false,
      type: "opaqueredirect",
      json: async () => ({ builtAt: "2026-12-08T02:00:00.000Z" }),
    } as unknown as Response;
    await expect(
      fetchServerBuiltAt(async () => opaqueRedirect),
    ).resolves.toBeNull();

    const invalidJson = new Response(JSON.stringify({ builtAt: "" }), {
      status: 200,
    });
    await expect(
      fetchServerBuiltAt(async () => invalidJson),
    ).resolves.toBeNull();

    const validJson = new Response(
      JSON.stringify({ builtAt: "2026-12-08T02:00:00.000Z" }),
      { status: 200 },
    );
    await expect(fetchServerBuiltAt(async () => validJson)).resolves.toBe(
      "2026-12-08T02:00:00.000Z",
    );
  });
});
