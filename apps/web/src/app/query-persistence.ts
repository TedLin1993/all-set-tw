import type { QueryClient } from "@tanstack/svelte-query";

const DB_NAME = "taiwan-fin-hub-query-cache";
const DB_VERSION = 1;
const STORE_NAME = "snapshots";
const SNAPSHOT_KEY = "default";
const SCHEMA_VERSION = 1;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SAVE_DEBOUNCE_MS = 500;
/** 還原快取時將 updatedAt 壓在預設 staleTime 之前，確保立刻顯示舊資料同時背景重新抓取最新資料。 */
const DEFAULT_STALE_OFFSET_MS = 60_000;

/**
 * 允許持久化的查詢前綴白名單。
 * 刻意排除 `connector-settings`、`connector-data-summary`、`mcp-auth-status` 與 `runtime`，
 * 避免暫存敏感驗證進度、OTP 狀態或必須即時檢查的權限結果。
 */
const PERSISTED_QUERY_PREFIXES = new Set([
  "bank",
  "creditCardBills",
  "investments",
  "investment-transactions",
  "invoices",
  "invoice-transaction-mappings",
  "invoice-matching-rules",
  "manualAssets",
  "manualAssetHistory",
  "exchange-rates",
  "netWorthHistory",
  "sync-jobs",
  "sync-reports",
  "sync-schedule",
  "classification-categories",
  "classification-rules",
  "ai-classification",
  "notifications",
  "releases",
]);

export interface PersistedQueryEntry {
  queryKey: readonly unknown[];
  queryHash: string;
  data: unknown;
  dataUpdatedAt: number;
}

export interface PersistedCacheSnapshot {
  schemaVersion: number;
  demoMode: boolean | null;
  savedAt: number;
  entries: PersistedQueryEntry[];
}

export interface QueryPersistenceStorage {
  read: () => Promise<PersistedCacheSnapshot | null>;
  write: (snapshot: PersistedCacheSnapshot) => Promise<void>;
  clear: () => Promise<void>;
}

export interface QueryPersistenceOptions {
  storage?: QueryPersistenceStorage | null;
  now?: () => number;
  maxAgeMs?: number;
  saveDebounceMs?: number;
  staleOffsetMs?: number;
}

export interface QueryPersistenceController {
  start: () => () => void;
  reconcileDemoMode: (demoMode: boolean) => Promise<void>;
  flush: () => Promise<void>;
  clear: () => Promise<void>;
  whenHydrated: () => Promise<void>;
}

export function shouldPersistQueryKey(queryKey: readonly unknown[]): boolean {
  return (
    queryKey.length > 0 &&
    typeof queryKey[0] === "string" &&
    PERSISTED_QUERY_PREFIXES.has(queryKey[0])
  );
}

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export function createIndexedDbStorage(): QueryPersistenceStorage {
  let dbPromise: Promise<IDBDatabase | null> | null = null;
  const getDb = () => {
    if (!dbPromise) dbPromise = openCacheDb();
    return dbPromise;
  };

  return {
    async read() {
      const db = await getDb();
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, "readonly");
          const request = tx.objectStore(STORE_NAME).get(SNAPSHOT_KEY);
          request.onsuccess = () => {
            resolve(
              (request.result as PersistedCacheSnapshot | undefined) ?? null,
            );
          };
          request.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    },
    async write(snapshot) {
      const db = await getDb();
      if (!db) return;
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, "readwrite");
          tx.objectStore(STORE_NAME).put(snapshot, SNAPSHOT_KEY);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    },
    async clear() {
      const db = await getDb();
      if (!db) return;
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, "readwrite");
          tx.objectStore(STORE_NAME).delete(SNAPSHOT_KEY);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    },
  };
}

function isValidSnapshot(value: unknown): value is PersistedCacheSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<PersistedCacheSnapshot>;
  return (
    candidate.schemaVersion === SCHEMA_VERSION &&
    (candidate.demoMode === null || typeof candidate.demoMode === "boolean") &&
    typeof candidate.savedAt === "number" &&
    Array.isArray(candidate.entries)
  );
}

function isValidEntry(value: unknown): value is PersistedQueryEntry {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<PersistedQueryEntry>;
  return (
    Array.isArray(candidate.queryKey) &&
    typeof candidate.queryHash === "string" &&
    typeof candidate.dataUpdatedAt === "number" &&
    candidate.data !== undefined
  );
}

function cloneJsonSafe<T>(value: T): { ok: true; value: T } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(JSON.stringify(value)) as T };
  } catch {
    return { ok: false };
  }
}

export function createQueryPersistence(
  queryClient: QueryClient,
  options: QueryPersistenceOptions = {},
): QueryPersistenceController {
  const storage =
    options.storage !== undefined ? options.storage : createIndexedDbStorage();
  const now = options.now ?? (() => Date.now());
  const maxAgeMs = options.maxAgeMs ?? MAX_AGE_MS;
  const saveDebounceMs = options.saveDebounceMs ?? SAVE_DEBOUNCE_MS;
  const staleOffsetMs = options.staleOffsetMs ?? DEFAULT_STALE_OFFSET_MS;

  let started = false;
  let hydrated = false;
  let hydratePromise: Promise<void> = Promise.resolve();
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  let currentDemoMode: boolean | null = null;
  let hydratedDemoMode: boolean | null = null;
  let hydratedUpdatedAtThreshold = 0;
  const hydratedHashes = new Set<string>();
  let writeChain: Promise<void> = Promise.resolve();

  function cancelScheduledSave() {
    if (saveTimer !== undefined) {
      clearTimeout(saveTimer);
      saveTimer = undefined;
    }
  }

  function collectSnapshot(): PersistedCacheSnapshot {
    const timestamp = now();
    const entries: PersistedQueryEntry[] = [];
    for (const query of queryClient.getQueryCache().getAll()) {
      // 只要仍有未過期的有效資料即保留（即使最近一次背景重抓因離線或 401 進入 error 狀態）。
      if (
        query.state.data === undefined ||
        query.state.dataUpdatedAt <= 0 ||
        !shouldPersistQueryKey(query.queryKey)
      ) {
        continue;
      }
      if (timestamp - query.state.dataUpdatedAt > maxAgeMs) continue;
      const clonedKey = cloneJsonSafe(query.queryKey);
      const clonedData = cloneJsonSafe(query.state.data);
      if (!clonedKey.ok || !clonedData.ok) continue;
      entries.push({
        queryKey: clonedKey.value,
        queryHash: query.queryHash,
        data: clonedData.value,
        dataUpdatedAt: query.state.dataUpdatedAt,
      });
    }
    return {
      schemaVersion: SCHEMA_VERSION,
      demoMode: currentDemoMode ?? hydratedDemoMode,
      savedAt: timestamp,
      entries,
    };
  }

  async function flush(): Promise<void> {
    cancelScheduledSave();
    if (!storage || !hydrated) return;
    if (!dirty) return;
    dirty = false;
    const snapshot = collectSnapshot();
    writeChain = writeChain.then(() => storage.write(snapshot)).catch(() => {});
    await writeChain;
  }

  function scheduleSave() {
    if (!storage || !started) return;
    dirty = true;
    if (!hydrated) return;
    cancelScheduledSave();
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      void flush();
    }, saveDebounceMs);
  }

  async function hydrate(): Promise<void> {
    if (!storage) {
      hydrated = true;
      return;
    }
    try {
      const snapshot = await storage.read();
      const timestamp = now();
      if (!isValidSnapshot(snapshot)) {
        hydrated = true;
        return;
      }
      if (timestamp - snapshot.savedAt > maxAgeMs) {
        await storage.clear();
        hydrated = true;
        return;
      }
      if (
        currentDemoMode !== null &&
        snapshot.demoMode !== null &&
        snapshot.demoMode !== currentDemoMode
      ) {
        await storage.clear();
        hydrated = true;
        return;
      }

      hydratedDemoMode = snapshot.demoMode;
      const staleTimestamp = timestamp - staleOffsetMs;
      hydratedUpdatedAtThreshold = staleTimestamp;

      for (const entry of snapshot.entries) {
        if (!isValidEntry(entry)) continue;
        if (!shouldPersistQueryKey(entry.queryKey)) continue;
        if (timestamp - entry.dataUpdatedAt > maxAgeMs) continue;

        const existing = queryClient
          .getQueryCache()
          .find({ queryKey: entry.queryKey, exact: true });
        if (
          existing &&
          existing.state.data !== undefined &&
          existing.state.dataUpdatedAt >= entry.dataUpdatedAt
        ) {
          continue;
        }

        const updatedAt = Math.min(entry.dataUpdatedAt, staleTimestamp);
        queryClient.setQueryData(entry.queryKey, entry.data, { updatedAt });
        hydratedHashes.add(entry.queryHash);
      }
    } catch {
      // 快取讀取失敗時靜默降級，讓正常網路查詢接手。
    } finally {
      hydrated = true;
      if (dirty) scheduleSave();
    }
  }

  async function reconcileDemoMode(demoMode: boolean): Promise<void> {
    currentDemoMode = demoMode;
    await hydratePromise;

    if (hydratedDemoMode !== null && hydratedDemoMode !== demoMode) {
      hydratedDemoMode = demoMode;
      cancelScheduledSave();
      dirty = false;
      if (storage) {
        writeChain = writeChain.then(() => storage.clear()).catch(() => {});
        await writeChain;
      }
      if (hydratedHashes.size > 0) {
        const staleHydratedHashes = new Set(hydratedHashes);
        hydratedHashes.clear();
        // 使用 resetQueries 而非 removeQueries，確保作用中的 observer 會立刻清除舊模式資料並重新查詢，
        // 同時保留已收到較新即時資料的查詢。
        await queryClient.resetQueries({
          predicate: (query) =>
            staleHydratedHashes.has(query.queryHash) &&
            query.state.dataUpdatedAt <= hydratedUpdatedAtThreshold,
        });
      }
      return;
    }

    if (hydratedDemoMode === null) {
      hydratedDemoMode = demoMode;
      if (queryClient.getQueryCache().getAll().length > 0) scheduleSave();
    }
  }

  async function clear(): Promise<void> {
    cancelScheduledSave();
    dirty = false;
    hydratedHashes.clear();
    if (!storage) return;
    writeChain = writeChain.then(() => storage.clear()).catch(() => {});
    await writeChain;
  }

  function start(): () => void {
    if (started) return () => {};
    started = true;
    hydratePromise = hydrate();

    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (
        (event.type === "updated" &&
          event.query.state.status === "success" &&
          event.action.type === "success") ||
        event.type === "removed"
      ) {
        if (shouldPersistQueryKey(event.query.queryKey)) {
          scheduleSave();
        }
      }
    });

    const hasDom =
      typeof window !== "undefined" && typeof document !== "undefined";
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") void flush();
    };
    const onPageHide = () => {
      void flush();
    };

    if (hasDom) {
      document.addEventListener("visibilitychange", onVisibilityChange);
      window.addEventListener("pagehide", onPageHide);
    }

    return () => {
      started = false;
      cancelScheduledSave();
      unsubscribe();
      if (hasDom) {
        document.removeEventListener("visibilitychange", onVisibilityChange);
        window.removeEventListener("pagehide", onPageHide);
      }
    };
  }

  return {
    start,
    reconcileDemoMode,
    flush,
    clear,
    whenHydrated: () => hydratePromise,
  };
}
