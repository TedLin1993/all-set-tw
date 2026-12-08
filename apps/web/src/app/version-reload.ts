// 伺服器已部署新版本時，PWA 或長開的分頁可能仍停在舊版 JS（除非剛好撞到 lazy chunk 404）。
// 這個模組會在啟動、切回前景、重新取得焦點、bfcache 恢復或切頁時檢查與本次建置一同產出的
// `/version.json`，偵測到伺服器端已有不同建置時自動重載；若使用者正在輸入、送出請求或開啟
// 操作型對話框，則暫緩到下一次閒置或切頁再重載，並透過 sessionStorage 防止無限重整迴圈。

const STORAGE_KEY = "taiwan-fin-hub-version-reload";
const MIN_CHECK_INTERVAL_MS = 15_000;
const GUARD_WINDOW_MS = 60_000;
const PENDING_RETRY_INTERVAL_MS = 2_000;

interface ReloadGuardRecord {
  target: string;
  at: number;
}

export interface VersionReloadOptions {
  currentBuiltAt: string;
  enabled?: boolean;
  isBusy?: () => boolean;
  canReload?: () => boolean;
  fetchServerBuiltAt?: () => Promise<string | null>;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  reload?: () => void;
  now?: () => number;
  minCheckIntervalMs?: number;
  guardWindowMs?: number;
  pendingRetryIntervalMs?: number;
}

export interface VersionReloadController {
  check: (options?: { force?: boolean }) => Promise<boolean>;
  flushPending: () => boolean;
  start: () => () => void;
}

export async function fetchServerBuiltAt(
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  try {
    const response = await fetchImpl("/version.json", {
      cache: "no-store",
      redirect: "manual",
    });
    if (!response.ok || response.type === "opaqueredirect") return null;
    const data: unknown = await response.json();
    if (
      typeof data !== "object" ||
      data === null ||
      !("builtAt" in data) ||
      typeof data.builtAt !== "string" ||
      data.builtAt.length === 0
    ) {
      return null;
    }
    return data.builtAt;
  } catch {
    return null;
  }
}

function isEditingElement(element: Element | null): boolean {
  if (!element) return false;
  if (typeof HTMLElement !== "undefined" && element instanceof HTMLElement) {
    if (element.isContentEditable) return true;
  }
  const tag = element.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function defaultCanReloadNow(): boolean {
  if (typeof document === "undefined") return true;
  if (isEditingElement(document.activeElement)) return false;
  if (document.querySelector("[data-block-auto-reload]")) return false;
  if (
    document.querySelector(
      '[role="dialog"]:not([data-allow-auto-reload]), [role="alertdialog"]:not([data-allow-auto-reload])',
    )
  ) {
    return false;
  }
  const hasPasswordDraft = Array.from(
    document.querySelectorAll('input[type="password"]'),
  ).some(
    (input) =>
      typeof HTMLInputElement !== "undefined" &&
      input instanceof HTMLInputElement &&
      input.value.length > 0,
  );
  return !hasPasswordDraft;
}

function defaultStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

function readGuard(
  storage: Pick<Storage, "getItem" | "setItem"> | null,
): ReloadGuardRecord | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "target" in parsed &&
      typeof parsed.target === "string" &&
      "at" in parsed &&
      typeof parsed.at === "number"
    ) {
      return { target: parsed.target, at: parsed.at };
    }
    return null;
  } catch {
    return null;
  }
}

function writeGuard(
  storage: Pick<Storage, "getItem" | "setItem"> | null,
  record: ReloadGuardRecord,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(record));
    return true;
  } catch {
    // 無痕模式／儲存被封鎖：寫不進去就無法防迴圈，停止自動重整。
    return false;
  }
}

export function createVersionReload(
  options: VersionReloadOptions,
): VersionReloadController {
  const {
    currentBuiltAt,
    enabled = true,
    isBusy = () => false,
    canReload = defaultCanReloadNow,
    fetchServerBuiltAt: loadServerBuiltAt = () => fetchServerBuiltAt(),
    reload = () => window.location.reload(),
    now = () => Date.now(),
    minCheckIntervalMs = MIN_CHECK_INTERVAL_MS,
    guardWindowMs = GUARD_WINDOW_MS,
    pendingRetryIntervalMs = PENDING_RETRY_INTERVAL_MS,
  } = options;
  const resolveStorage = () =>
    options.storage !== undefined ? options.storage : defaultStorage();

  let started = false;
  let pendingTarget: string | null = null;
  let lastCheckedAt = -Infinity;
  let inFlight: Promise<boolean> | null = null;
  let pendingRetryTimer: ReturnType<typeof setInterval> | undefined;

  function stopPendingRetry() {
    if (pendingRetryTimer === undefined) return;
    clearInterval(pendingRetryTimer);
    pendingRetryTimer = undefined;
  }

  function schedulePendingRetry() {
    if (
      !started ||
      !enabled ||
      !pendingTarget ||
      pendingRetryTimer !== undefined ||
      pendingRetryIntervalMs <= 0
    ) {
      return;
    }
    pendingRetryTimer = setInterval(() => {
      flushPending();
    }, pendingRetryIntervalMs);
  }

  function flushPending(): boolean {
    if (!enabled || !pendingTarget) {
      stopPendingRetry();
      return false;
    }
    if (isBusy() || !canReload()) {
      schedulePendingRetry();
      return false;
    }

    const target = pendingTarget;
    const timestamp = now();
    const storage = resolveStorage();
    const previous = readGuard(storage);
    if (
      previous &&
      (previous.target === target ||
        (previous.at > 0 && timestamp - previous.at < guardWindowMs))
    ) {
      pendingTarget = null;
      stopPendingRetry();
      return false;
    }
    if (!writeGuard(storage, { target, at: timestamp })) {
      pendingTarget = null;
      stopPendingRetry();
      return false;
    }

    pendingTarget = null;
    stopPendingRetry();
    reload();
    return true;
  }

  async function check(checkOptions?: { force?: boolean }): Promise<boolean> {
    if (!enabled || !currentBuiltAt) return false;
    if (pendingTarget) return flushPending();
    if (inFlight) return inFlight;

    const force = checkOptions?.force ?? false;
    const timestamp = now();
    if (!force && timestamp - lastCheckedAt < minCheckIntervalMs) return false;

    lastCheckedAt = timestamp;
    inFlight = (async () => {
      const serverBuiltAt = await loadServerBuiltAt();
      if (!serverBuiltAt || serverBuiltAt === currentBuiltAt) return false;
      pendingTarget = serverBuiltAt;
      return flushPending();
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  function start(): () => void {
    if (!enabled) return () => {};
    started = true;

    const hasDom =
      typeof window !== "undefined" && typeof document !== "undefined";
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void check();
    };
    const onFocus = () => {
      void check();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) void check({ force: true });
    };

    if (hasDom) {
      document.addEventListener("visibilitychange", onVisibilityChange);
      window.addEventListener("focus", onFocus);
      window.addEventListener("pageshow", onPageShow);
    }
    void check();

    return () => {
      started = false;
      stopPendingRetry();
      if (hasDom) {
        document.removeEventListener("visibilitychange", onVisibilityChange);
        window.removeEventListener("focus", onFocus);
        window.removeEventListener("pageshow", onPageShow);
      }
    };
  }

  return { check, flushPending, start };
}
