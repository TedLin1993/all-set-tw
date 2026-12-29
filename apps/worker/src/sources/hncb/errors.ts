import type { SourceSyncError, SourceSyncErrorSource } from "../sync-error";

export class HncbVerificationRequiredError
  extends Error
  implements SourceSyncErrorSource
{
  constructor(message: string) {
    super(message);
    this.name = "HncbVerificationRequiredError";
  }

  toSyncError(): SourceSyncError {
    return { status: 400, code: "USER_ACTION_REQUIRED", needsUserAction: true };
  }
}

/** 登入後 session 失效（信封 code 屬 SESSION_EXPIRED_CODES）；保留 code 供呼叫端分類。 */
export class HncbSessionExpiredError extends HncbVerificationRequiredError {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "HncbSessionExpiredError";
  }
}

export class HncbCredentialRejectedError extends HncbVerificationRequiredError {
  constructor(message: string) {
    super(message);
    this.name = "HncbCredentialRejectedError";
  }
}

export class HncbCaptchaRejectedError extends HncbVerificationRequiredError {
  constructor(message: string) {
    super(message);
    this.name = "HncbCaptchaRejectedError";
  }
}

export class HncbConnectionError
  extends Error
  implements SourceSyncErrorSource
{
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "HncbConnectionError";
    if (cause !== undefined) this.cause = cause;
  }

  toSyncError(): SourceSyncError {
    return { status: 502, code: "HNCB_CONNECTION_FAILED" };
  }
}
