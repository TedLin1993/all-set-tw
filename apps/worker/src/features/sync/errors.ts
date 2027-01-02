import { connectorCatalog, type ConnectorId } from "@taiwan-fin-hub/shared";
import { sourceOutageCode } from "../../sources/bank-error";
import { sourceSyncErrorOf } from "../../sources/sync-error";

export class SyncAlreadyRunningError extends Error {
  constructor(readonly connectorId: ConnectorId) {
    super(`${connectorId} sync is already running.`);
  }
}

export class NeedsUserActionError extends Error {
  constructor(message: string) {
    super(message);
  }
}

/** 來源已停止服務（`retiredConnectors`），提示改連承接的來源。 */
export function retiredConnectorError(
  connectorId: ConnectorId,
  successorId: ConnectorId,
) {
  const successorTitle = connectorCatalog[successorId].title;
  return new NeedsUserActionError(
    `${connectorCatalog[connectorId].title}已併入${successorTitle}，不再同步，請改為連接${successorTitle}。`,
  );
}

/** 同步期間連線設定已變更；屬一般失敗而非 needs_user_action，讓下次排程可直接以新設定重試。 */
export class ConnectorSettingsChangedError extends Error {
  constructor(message = "連線設定在同步期間已變更，請重新同步。") {
    super(message);
    this.name = "ConnectorSettingsChangedError";
  }
}

/** 自動辨識驗證碼失敗，前端應直接改走人工驗證碼流程。 */
export class ManualCaptchaRequiredError extends NeedsUserActionError {}

export class NextbankCaptchaRequiredError extends NeedsUserActionError {}

/** 來源錯誤以 `toSyncError().needsUserAction` 自行宣告；未宣告時依錯誤訊息判斷。 */
export function isUserActionError(error: unknown) {
  const declared = sourceSyncErrorOf(error)?.needsUserAction;
  if (declared !== undefined) return declared;
  if (error instanceof NeedsUserActionError) return true;
  const message = error instanceof Error ? error.message : String(error);
  // 附上的底層原因可能含 verification 等字樣；維護或連不上不需要使用者處理。
  if (sourceOutageCode(message)) return false;
  return /OTP|verification|requires.*login|requires.*session|requires.*user action/i.test(
    message,
  );
}

export function safeErrorMessage(error: unknown) {
  const message = normalizeErrorText(
    redactSensitiveText(
      error instanceof Error
        ? error.message
        : error === null || error === undefined
          ? ""
          : String(error),
    ),
    300,
  );
  return message || "同步失敗，但未取得錯誤原因。";
}

export function safeErrorLogDetails(error: unknown) {
  const errorName = normalizeErrorText(
    error instanceof Error ? error.name : typeof error,
    80,
  );
  const stack =
    error instanceof Error
      ? sanitizeErrorDiagnostic(
          (error.stack ?? "").split("\n").slice(1).join("\n"),
          1_500,
        )
      : "";
  const cause = error instanceof Error ? error.cause : undefined;
  const causeName =
    cause instanceof Error
      ? normalizeErrorText(cause.name, 80) || "UnknownError"
      : "";
  const causeStack =
    cause instanceof Error
      ? sanitizeErrorDiagnostic(
          (cause.stack ?? "").split("\n").slice(1).join("\n"),
          500,
        )
      : "";
  const stage =
    error instanceof Error &&
    "stage" in error &&
    typeof error.stage === "string"
      ? normalizeErrorText(error.stage, 80)
      : "";

  return {
    errorName: errorName || "UnknownError",
    ...(stage ? { stage } : {}),
    ...(stack ? { stack } : {}),
    ...(causeName ? { causeName } : {}),
    ...(causeStack ? { causeStack } : {}),
  };
}

function normalizeErrorText(value: string, maxLength: number) {
  return value.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function sanitizeErrorDiagnostic(value: string, maxLength: number) {
  return redactSensitiveText(value).trim().slice(0, maxLength);
}

// Upstream error text can echo account identifiers or tokens; redact before it
// reaches sync records, API responses, or logs.
function redactSensitiveText(value: string) {
  return value
    .replace(/https?:\/\/\S+/gi, "[URL]")
    .replace(
      /\b(authorization|cookie|password|passwd|token|secret|session(?:cookies?)?)\s*[:=]\s*([^\s,;]+)/gi,
      "$1=[redacted]",
    )
    .replace(/\b(?:Bearer\s+)?[A-Za-z0-9+/_=-]{24,}\b/g, "[redacted]")
    .replace(/\b[A-Z][1289]\d{8}\b/g, "[redacted]")
    .replace(/\b\d{10,}\b/g, "[redacted]");
}
