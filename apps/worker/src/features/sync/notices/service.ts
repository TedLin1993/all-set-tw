import {
  bankNoticePages,
  canCheckBankNotice,
  type BankNoticeResponse,
  type ConnectorId,
  type NoticeBank,
} from "@taiwan-fin-hub/shared";
import type { Env } from "../../../platform/env";
import { isDemoMode } from "../../../platform/http";
import {
  closeBrowserSession,
  launchBrowserWithRetry,
} from "../../../sources/browser";
import { findSyncJob } from "../scheduling/repository";
import { matchMaintenance } from "./maintenance";
import {
  detailText,
  noticeRequest,
  parseAnnouncements,
  type Announcement,
} from "./sources";

/** 讀不到時回傳空字串；官網已移除的頁面（404、410 或轉到找不到頁面）回傳 null。 */
async function readPublicPage(
  url: string,
  signal: AbortSignal,
  body?: string,
): Promise<string | null> {
  const response = await fetch(url, {
    signal,
    // Workers 未開 fetch_redirect_error 時不接受 "error"；改為不跟隨轉址，3xx 視為讀取失敗。
    redirect: "manual",
    ...(body
      ? {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body,
        }
      : {}),
  });
  const location = response.headers.get("location") ?? "";
  if (
    response.status === 404 ||
    response.status === 410 ||
    (response.status >= 300 &&
      response.status < 400 &&
      /not.?found|404/i.test(location))
  ) {
    await response.body?.cancel();
    return null;
  }
  // 防機器人驗證頁常以 202 等狀態回傳，只接受 200 的內容。
  if (
    response.status !== 200 ||
    !response.body ||
    response.headers.get("content-type")?.includes("application/pdf")
  ) {
    await response.body?.cancel();
    return "";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > 2 * 1024 * 1024) {
      await reader.cancel();
      return "";
    }
    text += decoder.decode(value, { stream: true });
  }
}

// 僅開啟公開公告，不使用銀行登入流程、憑證或已登入的工作階段。
async function readRenderedNotices(
  bank: "rakuten" | "feib",
  binding: Fetcher,
  failedAt: number,
) {
  const browser = await launchBrowserWithRetry(binding);
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const listUrl = bankNoticePages[bank];
    const open = async (url: string) => {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      if (new URL(page.url()).origin !== new URL(listUrl).origin)
        throw new Error("Unexpected announcement origin");
    };
    await open(listUrl);
    await page.waitForSelector(
      bank === "rakuten"
        ? 'a[href*="/portal/news/"]'
        : 'a[href*="activity?id="]',
    );
    const items = parseAnnouncements(bank, await page.content());
    return await findNotice(bank, items, failedAt, async (url) => {
      await open(url);
      await page.waitForFunction(() =>
        /維護|暫停|停機/.test(document.body.innerText),
      );
      return page.evaluate(() => document.body.innerText.slice(0, 20000));
    });
  } finally {
    await closeBrowserSession(binding, browser);
  }
}

async function findNotice(
  bank: NoticeBank,
  items: Announcement[],
  failedAt: number,
  load: (url: string) => Promise<string | null>,
) {
  for (const item of items) {
    const match = matchMaintenance(bank, item.text, item.url, failedAt);
    if (match) return match;
  }
  // 詳情逐一讀取，找到符合的公告即停止。限制外部請求數，不以失敗觸發重試。
  let incomplete = false;
  for (const item of items.filter((item) => item.detail).slice(0, 3)) {
    const text = await load(item.url).catch(() => "");
    // 已移除的公告不會說明維護時段，略過不算讀取不完整。
    if (text === null) continue;
    if (!text) {
      incomplete = true;
      continue;
    }
    const match = matchMaintenance(bank, text, item.url, failedAt);
    if (match) return match;
  }
  if (incomplete) throw new Error("Incomplete announcement details");
  return null;
}

async function lookup(bank: NoticeBank, failedAt: number, env: Env) {
  if (bank === "rakuten" || bank === "feib")
    return readRenderedNotices(bank, env.BROWSER, failedAt);
  const signal = AbortSignal.timeout(7000);
  const { url, body } = noticeRequest(bank);
  const source = await readPublicPage(url, signal, body);
  if (!source?.trim()) throw new Error("Missing announcement list");
  const items = parseAnnouncements(bank, source);
  return findNotice(bank, items, failedAt, async (url) => {
    const html = await readPublicPage(url, signal);
    return html === null ? null : detailText(html);
  });
}

export async function getBankNotice(
  env: Env,
  connectorId: ConnectorId,
  origin: string,
): Promise<BankNoticeResponse> {
  const empty = { lastRunAt: null, notice: null };
  if (isDemoMode(env) || !Object.hasOwn(bankNoticePages, connectorId))
    return empty;
  const job = await findSyncJob(env.DB, connectorId, "all");
  if (
    !job?.last_run_at ||
    job.last_status !== "failed" ||
    (job.locked_until && Date.parse(job.locked_until) > Date.now()) ||
    !canCheckBankNotice(connectorId, job.last_error_code, job.last_error)
  )
    return empty;

  const lastRunAt = job.last_run_at;
  const failedAt = Date.parse(lastRunAt);
  if (!Number.isFinite(failedAt)) return empty;
  // 同一筆失敗重新開啟詳情時共用結果，含未找到公告的情況。只快取公開摘要。
  const key = new URL(`/bank-notices/${connectorId}/${failedAt}`, origin).href;
  const cache = await caches.open("bank-notices").catch(() => null);
  const hit = await cache?.match(key).catch(() => null);
  if (hit)
    return {
      lastRunAt,
      notice: await hit.json<BankNoticeResponse["notice"]>(),
    };
  const notice = await lookup(connectorId, failedAt, env).catch(
    () => undefined,
  );
  if (notice === undefined)
    return { lastRunAt, notice: null, lookupFailed: true };
  await cache
    ?.put(
      key,
      Response.json(notice, {
        headers: { "Cache-Control": "public, max-age=600" },
      }),
    )
    .catch(() => {});
  return { lastRunAt, notice };
}
