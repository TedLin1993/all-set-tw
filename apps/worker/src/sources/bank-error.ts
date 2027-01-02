import type { SyncErrorCode } from "@taiwan-fin-hub/shared";

// 只轉述銀行錯誤欄位裡明確的服務狀態，不把未知文字、識別碼或回應原文寫入同步紀錄。
export function bankServiceReason(message: unknown): string | undefined {
  if (typeof message !== "string") return;
  const text = message.trim().replace(/^<p>\s*/i, "");
  if (text.startsWith("請更新至最新版本")) return "銀行要求更新應用程式版本";
  if (
    /^(?:本行|銀行)?(?:系統維護中|維護作業中|系統維護期間|正在進行系統維護|系統正在維護|system (?:is )?under maintenance)(?:[，。！、,!\s]|$)/i.test(
      text,
    )
  )
    return "銀行回報系統正在維護";
  const reason = text.match(
    /^(?:本行)?(系統忙碌中?|系統暫停服務|服務暫時無法使用|目前無法提供服務|暫時無法提供服務|連線逾時|請求過於頻繁|交易逾時|服務暫停中|系統異常)(?:[，。！、,!\s]|$)/,
  )?.[1];
  return reason ? `銀行回報${reason}` : undefined;
}

/** 從境外連線時，銀行暫停服務與限制境外連線的現象相同，無法分辨，因此兩者並列。 */
export const BANK_UNREACHABLE_HINT = "銀行可能暫停服務或限制境外連線";

/** Cloudflare 連不上銀行主機時產生的狀態碼（拒絕連線、連線逾時、無法到達），不是銀行的回應。 */
export function bankUnreachableReason(status: number): string | undefined {
  return status >= 521 && status <= 523
    ? `無法連線到銀行，${BANK_UNREACHABLE_HINT}（HTTP ${status}）`
    : undefined;
}

// 非成功回應可能是閘道 HTML、空內容或不受信任的 JSON。只讀取小型錯誤回應。
export async function bankHttpFailure(response: Response): Promise<string> {
  const unreachable = bankUnreachableReason(response.status);
  if (unreachable) return unreachable;
  const status = `銀行回傳 HTTP ${response.status}`;
  const reader = response.body?.getReader();
  if (!reader) return status;
  try {
    const decoder = new TextDecoder();
    let text = "";
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8192) return status;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    let message: unknown = text;
    if (text.trimStart().startsWith("{")) {
      const data = JSON.parse(text);
      message =
        data.error?.errorMessage ??
        data.error?.message ??
        data.errorMessage ??
        data.message ??
        data.ReturnMessage ??
        data.desc ??
        data.statusDesc ??
        data.msg ??
        data.ResCode?.RtnDesc ??
        data.ResCode?.RtnMsg ??
        data.RtnMsg;
    }
    const reason = bankServiceReason(message);
    return reason ? `${reason}（HTTP ${response.status}）` : status;
  } catch {
    return status;
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

/**
 * 連線層錯誤沒有銀行回應，只能從底層訊息得知原因（連線中斷、DNS、TLS 等）。
 * 使用者會轉貼同步訊息回報，因此去識別後一併寫出。
 */
export function safeTransportDetail(error: unknown) {
  const message = error instanceof Error ? error.message : "unknown";
  return message
    .replace(/https?:\/\/[^\s?]+(?:\?[^\s]*)?/gi, "[url]")
    .replace(/[A-Za-z0-9_-]{24,}/g, "[redacted]")
    .slice(0, 160);
}

/**
 * 應為 JSON 的回應無法解析時，說明實際收到的內容。網頁只取標題，不帶內文；
 * 內文僅用來辨識簡短的維護頁與拒絕連線頁，仍有密碼欄位時可能只是維護預告，不採計。
 */
export function nonJsonReason(text: string): string {
  if (!text.trim()) return "銀行回傳空白內容";
  if (!text.trimStart().startsWith("<")) return "銀行回傳的內容不是 JSON";
  const title = (/<title[^>]*>([^<]*)/i.exec(text)?.[1] ?? "")
    .replace(/\s+/g, " ")
    .replace(/\d{6,}/g, "[redacted]")
    .trim()
    .slice(0, 40);
  const body = text
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const detail = title ? `（網頁標題：${title}）` : "";
  if (body.length < 600 && !/type=["']?password/i.test(text)) {
    if (/系統(?:正在)?維護|維護作業|暫停(?:提供)?(?:登入)?服務/.test(body))
      return `銀行回傳系統維護或暫停服務網頁${detail}`;
    if (
      /request rejected|access denied|forbidden|attention required|security verification/i.test(
        body,
      )
    )
      return `銀行回傳拒絕連線網頁，${BANK_UNREACHABLE_HINT}${detail}`;
  }
  return `銀行回傳網頁而不是資料${detail}`;
}

/**
 * 由同步錯誤的固定文字判斷是否為官方維護或連不上；兩者都不需要使用者處理。
 * 只有官方明確表示維護或暫停服務時才算維護，推測或閘道錯誤一律視為連不上。
 */
export function sourceOutageCode(
  message: string,
):
  | Extract<SyncErrorCode, "SOURCE_MAINTENANCE" | "SOURCE_UNREACHABLE">
  | undefined {
  if (
    message.includes(BANK_UNREACHABLE_HINT) ||
    /維護中或忙碌|可能正在維護/.test(message)
  )
    return "SOURCE_UNREACHABLE";
  if (
    /系統(?:正在)?維護|維護作業|維護公告|暫停(?:提供)?(?:登入)?服務|服務暫停/.test(
      message,
    )
  )
    return "SOURCE_MAINTENANCE";
  if (
    /HTTP[ _]50[234]\b|(?:連線|請求|回應)逾時|(?:回報|顯示|平台訊息：)(?:服務暫時無法使用|目前無法提供服務|暫時無法提供服務)|服務暫時無法連線|無法連線到/.test(
      message,
    )
  )
    return "SOURCE_UNREACHABLE";
  return undefined;
}
