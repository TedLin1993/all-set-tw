import { ApiRequestError } from "@/shared/api/client";

/** 伺服器判定自動辨識驗證碼失敗，應改走人工驗證碼流程。 */
export function isManualCaptchaRequired(error: unknown) {
  return (
    error instanceof ApiRequestError && error.code === "MANUAL_CAPTCHA_REQUIRED"
  );
}

/**
 * 送出驗證碼或 OTP 後失敗的訊息。伺服器回應錯誤時畫面會清除目前的驗證碼，
 * 因此提示重新取得；銀行頁面或 API 格式改變時重新取得也無法解決，不附加提示。
 */
export function captchaBankFailureMessage(error: unknown) {
  const message = error instanceof Error ? error.message : "驗證或同步失敗";
  // 來源訊息若已提示重新取得驗證碼，避免重複追加。
  const needsHint =
    error instanceof ApiRequestError &&
    !/格式已(?:變更|改變)|重新取得驗證碼|銀行回[報傳]|銀行登入頁顯示|HTTP \d{3}|無法連線|連線逾時|回應逾時/.test(
      message,
    );
  return needsHint ? `${message} 請重新取得驗證碼。` : message;
}

export function needsNextbankCaptcha(connectorId: string, error: unknown) {
  return (
    connectorId === "nextbank" &&
    error instanceof ApiRequestError &&
    error.code === "NEXTBANK_CAPTCHA_REQUIRED"
  );
}

/**
 * 需要輸入登入後 OTP 的銀行，伺服器暫時保留已登入或待驗證的工作階段：
 * 兆豐（異地簡訊）、台北富邦（雙重驗證簡訊／Email）。
 */
export function isBankOtpRequired(connectorId: string, error: unknown) {
  if (!(error instanceof ApiRequestError)) return false;
  if (connectorId === "megabank")
    return error.code === "MEGABANK_SMS_OTP_REQUIRED";
  if (connectorId === "fubon") return error.code === "FUBON_OTP_REQUIRED";
  return false;
}

/**
 * 兆豐／台北富邦驗證碼送出後失敗時的下一步：驗證碼本身錯誤可原地重新輸入，
 * 其餘情況（工作階段逾時、連線失敗、同步中等）一律回到初始狀態重新取得驗證碼。
 */
export function megabankOtpFailure(error: unknown): "retry" | "reset" {
  return error instanceof ApiRequestError &&
    (error.code === "MEGABANK_OTP_INVALID" ||
      error.code === "FUBON_OTP_INVALID")
    ? "retry"
    : "reset";
}
