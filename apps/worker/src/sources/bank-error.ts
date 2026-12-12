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

// 非成功回應可能是閘道 HTML、空內容或不受信任的 JSON。只讀取小型錯誤回應。
export async function bankHttpFailure(response: Response): Promise<string> {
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
