import type { SourceSyncError, SourceSyncErrorSource } from "../sync-error";

/** 訊息會顯示在前端，只能使用固定文字與代碼，不得帶入銀行回應原文。 */
export class CtbcConnectionError
  extends Error
  implements SourceSyncErrorSource
{
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CtbcConnectionError";
  }

  toSyncError(): SourceSyncError {
    return { status: 502, code: "CTBC_CONNECTION_FAILED" };
  }
}

export class CtbcVerificationRequiredError
  extends Error
  implements SourceSyncErrorSource
{
  constructor(message: string) {
    super(message);
    this.name = "CtbcVerificationRequiredError";
  }

  toSyncError(): SourceSyncError {
    return { status: 400, code: "USER_ACTION_REQUIRED", needsUserAction: true };
  }
}
