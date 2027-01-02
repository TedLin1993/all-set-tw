import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import puppeteer, { type Browser, type Page } from "@cloudflare/puppeteer";
import {
  BrowserSessionCleanupError,
  prepareBrowserLoginWithRetry,
} from "../../src/sources/browser";

vi.mock("@cloudflare/puppeteer", () => ({
  default: { launch: vi.fn(), limits: vi.fn() },
}));

function browserSession(id: string) {
  return {
    sessionId: () => id,
    close: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    once: vi.fn(),
  } as unknown as Browser;
}

function diagnosticPage(maintenance = false) {
  const listeners = new Map<string, (value: unknown) => void>();
  const send = vi.fn(async (method: string) =>
    method === "Page.getFrameTree"
      ? {
          frameTree: {
            frame: {
              url: "https://bank.example/login?token=private-token#secret",
            },
          },
        }
      : { result: { value: maintenance ? "maintenance" : undefined } },
  );
  const detach = vi.fn().mockResolvedValue(undefined);
  const page = {
    url: () => "https://bank.example/login?token=private-token#secret",
    on: (event: string, handler: (value: unknown) => void) =>
      listeners.set(event, handler),
    off: (event: string) => listeners.delete(event),
    createCDPSession: vi.fn().mockResolvedValue({ send, detach }),
  } as unknown as Page;
  return { page, listeners };
}

const allowed = {
  allowedBrowserAcquisitions: 1,
  timeUntilNextAllowedBrowserAcquisition: 0,
  activeSessions: [],
  maxConcurrentSessions: 2,
};

describe("Browser Run 登入前復原與用量限制", () => {
  let binding: Parameters<typeof prepareBrowserLoginWithRetry>[0]["binding"];
  let fetch: ReturnType<typeof vi.fn>;

  // Exercise the binding fetch wrapper, including headers discarded by the SDK.
  function acquireFromResponses(responses: Response[]) {
    let sessions = 0;
    vi.mocked(puppeteer.launch).mockImplementation(async (wrappedBinding) => {
      const response = await wrappedBinding.fetch(
        "https://fake.host/v1/devtools/browser?keep_alive=60000",
        { method: "POST" },
      );
      const body = await response.text();
      if (response.status !== 200)
        throw new Error(
          `Unable to create new browser: code: ${response.status}: message: ${body}`,
        );
      return browserSession(`session-${++sessions}`);
    });
    fetch.mockImplementation(
      async (input: Request | string, init?: RequestInit) => {
        const method =
          init?.method ?? (input instanceof Request ? input.method : "GET");
        if (method === "DELETE") return new Response(null, { status: 200 });
        const response = responses.shift();
        if (!response) throw new Error("Unexpected browser acquisition");
        return response;
      },
    );
  }

  function logEntries(event: string) {
    return vi
      .mocked(console.warn)
      .mock.calls.map(([value]) => JSON.parse(String(value)))
      .filter((entry) => entry.event === event);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    binding = { fetch } as unknown as typeof binding;
    vi.mocked(puppeteer.limits).mockResolvedValue(allowed);
    vi.mocked(puppeteer.launch).mockImplementation(async () =>
      browserSession("fresh-session"),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("準備成功只開一次，保留該 session 給後續登入", async () => {
    const prepare = vi.fn().mockResolvedValue({ captcha: "prepared-image" });
    const result = await prepareBrowserLoginWithRetry({
      binding,
      connectorId: "bank",
      prepare,
    });
    expect(result.value).toEqual({ captcha: "prepared-image" });
    expect(puppeteer.launch).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledOnce();
    expect(result.browser.close).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("遠端確認關閉前不開下一個 session，診斷移除敏感內容", async () => {
    const first = browserSession("first-session");
    const second = browserSession("second-session");
    vi.mocked(first.close).mockRejectedValue(new Error("CDP unresponsive"));
    vi.mocked(puppeteer.launch)
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    let confirmClose: (() => void) | undefined;
    fetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          confirmClose = () => resolve(new Response(null, { status: 200 }));
        }),
    );
    const { page, listeners } = diagnosticPage();
    let attempts = 0;
    const pending = prepareBrowserLoginWithRetry({
      binding,
      connectorId: "bank",
      prepare: async (
        _browser,
        observePage,
        _signal,
        _attempt,
        reportStage,
      ) => {
        if (++attempts > 1) return "ready";
        reportStage("restore_session");
        observePage(page);
        listeners.get("requestfailed")?.({
          url: () =>
            "https://user:private-password@bank.example/login?cookie=private-cookie",
          failure: () => ({
            errorText: "net::ERR_CONNECTION_RESET private-token",
          }),
        });
        listeners.get("response")?.({
          request: () => ({ isNavigationRequest: () => false }),
          url: () => "https://bank.example/login?password=private-password",
          status: () => 503,
        });
        throw new Error("net::ERR_CONNECTION_RESET private-password");
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(puppeteer.launch).toHaveBeenCalledOnce();
    confirmClose!();
    await expect(pending).resolves.toMatchObject({
      browser: second,
      value: "ready",
    });
    const log = JSON.stringify(vi.mocked(console.warn).mock.calls);
    expect(log).toContain("bank.example/login");
    expect(log).toContain("net::ERR_CONNECTION_RESET");
    expect(log).toContain('\\"cdpResponsive\\":true');
    expect(log).not.toMatch(/private-|token=|cookie=|password=|#secret/);
    expect(logEntries("browser_login_preparation_failed")[0]).toMatchObject({
      stage: "restore_session",
      timeoutSource: null,
      totalElapsedMs: 0,
    });
    expect(listeners.size).toBe(0);
  });

  it("停滯最多三次、每次六十秒；每次失敗都關閉 session", async () => {
    const sessions: Browser[] = [];
    vi.mocked(puppeteer.launch).mockImplementation(async () => {
      const session = browserSession(`session-${sessions.length}`);
      sessions.push(session);
      return session;
    });
    const prepare = vi.fn(() => new Promise<never>(() => {}));
    const pending = prepareBrowserLoginWithRetry({
      binding,
      connectorId: "bank",
      prepare,
    });
    const failed = expect(pending).rejects.toThrow("登入頁沒有在期限內");
    await vi.advanceTimersByTimeAsync(180_000);
    await failed;
    expect(prepare).toHaveBeenCalledTimes(3);
    expect(puppeteer.launch).toHaveBeenCalledTimes(3);
    for (const session of sessions)
      expect(session.close).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(logEntries("browser_login_preparation_failed")[0]).toMatchObject({
      stage: "initialize_page",
      timeoutSource: "page_preparation",
      preparationElapsedMs: 60_000,
      totalElapsedMs: 60_000,
    });
  });

  it.each(["timeout", "http_error"])(
    "清理無法確認時停止重開（%s）",
    async (mode) => {
      if (mode === "timeout") {
        fetch.mockImplementation(() => new Promise<never>(() => {}));
      } else {
        fetch.mockResolvedValue(new Response(null, { status: 503 }));
      }
      const prepare = vi
        .fn()
        .mockRejectedValue(new Error("net::ERR_CONNECTION_RESET"));
      const pending = prepareBrowserLoginWithRetry({
        binding,
        connectorId: "bank",
        prepare,
      });
      const failed = expect(pending).rejects.toBeInstanceOf(
        BrowserSessionCleanupError,
      );
      await vi.advanceTimersByTimeAsync(4_000);
      await failed;
      expect(puppeteer.launch).toHaveBeenCalledOnce();
    },
  );

  it.each(["credentials", "maintenance"])(
    "帳密與維護不重試（%s）",
    async (kind) => {
      const error = new Error("銀行拒絕登入");
      const prepare = vi.fn().mockRejectedValue(error);
      if (kind === "maintenance") {
        const { page } = diagnosticPage(true);
        prepare.mockImplementation(
          async (_browser, observePage: (page: Page) => void) => {
            observePage(page);
            throw Object.assign(new Error("form timeout"), {
              name: "TimeoutError",
            });
          },
        );
      }
      const pending = prepareBrowserLoginWithRetry({
        binding,
        connectorId: "bank",
        prepare,
      });
      if (kind === "maintenance")
        await expect(pending).rejects.toThrow("銀行登入頁顯示系統維護中");
      else await expect(pending).rejects.toBe(error);
      expect(puppeteer.launch).toHaveBeenCalledOnce();
      expect(prepare).toHaveBeenCalledOnce();
    },
  );

  it.each([
    {
      error: new Error("net::ERR_CONNECTION_RESET at https://bank.example"),
      responded: false,
      message:
        "無法連線到銀行登入頁，銀行可能暫停服務或限制境外連線（ERR_CONNECTION_RESET）。",
    },
    {
      error: Object.assign(new Error("navigation"), { name: "TimeoutError" }),
      responded: false,
      message: "等待銀行登入頁回應逾時，銀行可能暫停服務或限制境外連線。",
    },
    {
      error: Object.assign(new Error("form"), { name: "TimeoutError" }),
      responded: true,
      message: "等待銀行登入頁回應逾時。",
    },
  ])(
    "重試後仍失敗時說明連線結果：$message",
    async ({ error, responded, message }) => {
      const { page, listeners } = diagnosticPage();
      const mainFrame = {};
      Object.assign(page, { mainFrame: () => mainFrame });
      await expect(
        prepareBrowserLoginWithRetry({
          binding,
          connectorId: "bank",
          prepare: async (_browser, observePage) => {
            observePage(page);
            if (responded)
              listeners.get("response")?.({
                request: () => ({ isNavigationRequest: () => true }),
                frame: () => mainFrame,
                url: () => "https://bank.example/login",
                status: () => 200,
              });
            throw error;
          },
        }),
      ).rejects.toMatchObject({ message });
    },
  );

  it.each(["limits", "http_429"])(
    "首次取得遇到限流，等待後重查額度並繼續登入準備（%s）",
    async (mode) => {
      const waitMs = mode === "limits" ? 20_000 : 25_000;
      if (mode === "limits") {
        vi.mocked(puppeteer.limits).mockResolvedValueOnce({
          ...allowed,
          allowedBrowserAcquisitions: 0,
          timeUntilNextAllowedBrowserAcquisition: waitMs,
        });
      } else {
        acquireFromResponses([
          new Response("Too many requests", {
            status: 429,
            headers: { "Retry-After": "25" },
          }),
          new Response(null, { status: 200 }),
        ]);
      }
      const prepare = vi.fn().mockResolvedValue("ready");
      const pending = prepareBrowserLoginWithRetry({
        binding,
        connectorId: "bank",
        prepare,
      });
      await vi.advanceTimersByTimeAsync(waitMs - 1);
      expect(puppeteer.launch).toHaveBeenCalledTimes(mode === "limits" ? 0 : 1);
      expect(prepare).not.toHaveBeenCalled();
      expect(puppeteer.limits).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toMatchObject({ value: "ready" });
      expect(puppeteer.launch).toHaveBeenCalledTimes(mode === "limits" ? 1 : 2);
      expect(puppeteer.limits).toHaveBeenCalledTimes(2);
      expect(prepare).toHaveBeenCalledOnce();
      expect(logEntries("browser_login_acquisition_wait")[0]).toMatchObject({
        attempt: 1,
        waitMs,
      });
    },
  );

  it.each(["initial", "replacement"])(
    "每日額度耗盡的 429 立即停止（%s）",
    async (mode) => {
      acquireFromResponses([
        ...(mode === "replacement"
          ? [new Response(null, { status: 200 })]
          : []),
        new Response("Browser time limit exceeded for today private-token", {
          status: 429,
          headers: { "Retry-After": "20" },
        }),
      ]);
      const prepare = vi
        .fn()
        .mockRejectedValue(new Error("net::ERR_CONNECTION_RESET"));
      await expect(
        prepareBrowserLoginWithRetry({ binding, connectorId: "bank", prepare }),
      ).rejects.toMatchObject({ kind: "daily_quota" });
      expect(puppeteer.launch).toHaveBeenCalledTimes(
        mode === "initial" ? 1 : 2,
      );
      expect(prepare).toHaveBeenCalledTimes(mode === "initial" ? 0 : 1);
      expect(logEntries("browser_login_acquisition_wait")).toHaveLength(0);
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(
        "private-token",
      );
    },
  );

  it("同步取消會關閉進行中的 session，並停止後續嘗試", async () => {
    const controller = new AbortController();
    binding.syncSignal = controller.signal;
    let preparationSignal: AbortSignal | undefined;
    const pending = prepareBrowserLoginWithRetry({
      binding,
      connectorId: "bank",
      prepare: async (_browser, _observe, signal) => {
        preparationSignal = signal;
        return new Promise<never>(() => {});
      },
    });
    const reason = new Error("sync cancelled");
    const failed = expect(pending).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(reason);
    await failed;
    expect(preparationSignal?.aborted).toBe(true);
    expect(puppeteer.launch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
  });
});
