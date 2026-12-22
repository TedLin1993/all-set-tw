import { selectBankItems, shouldWriteItem } from "../bank-items";
import type { SyncEnv } from "../../features/sync/execution";
import type { Env } from "../../platform/env";
import type { SyncTrigger } from "../../db";
import type { SyncOutcome } from "../../features/sync/types";
import {
  requireConnectorSettings,
  encryptConnectorConfig,
  serializePublicConfig,
} from "../../features/sync/config";
import { decryptJson, encryptJson } from "../../platform/crypto";
import { configEncryptionKey } from "../../platform/config";
import { parseCathaybkConfig } from "./protocol";
import { logCathayLoanStage } from "./loan-overview";
import {
  parsePublicConnectorConfig,
  splitConnectorCursorState,
} from "../../features/sync/connector-state";
import {
  ConnectorSettingsChangedError,
  ManualCaptchaRequiredError,
  NeedsUserActionError,
} from "../../features/sync/errors";
import {
  recognizeNumericCaptcha,
  ValidateNumberOcrError,
} from "../../features/ocr/service";
import { CaptchaUnreadableError } from "../captcha-retry";
import {
  createCathaybkConnector,
  prepareCathayCaptcha,
  CathayAutoCaptchaFailedError,
  CathayCaptchaSessionExpiredError,
  CathayManualCaptchaRejectedError,
  CathayOtpChannelRequiredError,
  CathayOtpRequiredError,
  CathayOtpInvalidError,
  CathayVerificationRequiredError,
  CathayOtpSessionExpiredError,
} from "./connector";
import {
  updateConnectorEncryptedConfigIfCurrent,
  connectorStateStatement,
  linkCanonicalBankAccountsStatement,
} from "../../features/sync/connector-repository";
import {
  type SyncWriteRecord,
  persistStagedSyncWrite,
} from "../../features/sync/persistence";
import {
  bankAccountRecord,
  bankBalanceSnapshotRecord,
  bankTransactionRecord,
  creditCardBillRecord,
} from "../../features/sync/record-mapper";
import {
  rebuildBankDepositHistory,
  dateFromIso,
} from "../../features/net-worth/service";
import {
  deactivateMissingCathayLoanAccountsStatement,
  prepareCathayDeposits,
  reconcileCathayUnpaidCurrentBillStatements,
} from "./repository";

function isCathayCurrentBill(raw: unknown): boolean {
  return (
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    (raw as { source?: unknown }).source === "C_BILL_Q_RecentBillInfo"
  );
}

export type CathaySyncOverrides = {
  captcha?: string;
  otp?: string;
  otpChannel?: "email" | "sms";
};

const CAPTCHA_CHALLENGE_FIELDS = [
  "captchaBrowserSessionId",
  "captchaBrowserSessionExpiresAt",
  "captchaDigitCount",
  "captcha",
] as const;

const OTP_CHALLENGE_FIELDS = [
  "browserSessionId",
  "browserSessionExpiresAt",
  "otp",
  "otpChannel",
] as const;

function stripFields<T extends Record<string, unknown>>(
  value: T,
  fields: readonly string[],
) {
  const cleaned: Record<string, unknown> = { ...value };
  for (const key of fields) delete cleaned[key];
  return cleaned;
}

/** 尚未到期的人工驗證碼工作階段；排程同步寫回設定時保留，避免使用者送出前失效。 */
function activeCaptchaChallengeFields(stored: Record<string, unknown>) {
  const sessionId =
    typeof stored.captchaBrowserSessionId === "string"
      ? stored.captchaBrowserSessionId
      : "";
  const expiresAt =
    typeof stored.captchaBrowserSessionExpiresAt === "string"
      ? stored.captchaBrowserSessionExpiresAt
      : "";
  if (!sessionId || !(Date.parse(expiresAt) > Date.now())) {
    return {};
  }
  return {
    captchaBrowserSessionId: sessionId,
    captchaBrowserSessionExpiresAt: expiresAt,
    ...(typeof stored.captchaDigitCount === "number"
      ? { captchaDigitCount: stored.captchaDigitCount }
      : {}),
  };
}

/** 人工驗證碼：開啟國泰登入頁擷取圖形驗證碼，保留 Browser session 等待使用者輸入。 */
export async function prepareCathayCaptchaSession(env: SyncEnv) {
  const connectorId = "cathaybk";
  const settings = await requireConnectorSettings(env.DB, connectorId);
  const stored = await decryptJson<Record<string, unknown>>(
    settings.encrypted_config,
    configEncryptionKey(env),
  );
  const config = parseCathaybkConfig({
    ...stored,
    ...parsePublicConnectorConfig(connectorId, settings.public_config),
  });
  let prepared: Awaited<ReturnType<typeof prepareCathayCaptcha>>;
  try {
    prepared = await prepareCathayCaptcha(env.BROWSER, config);
  } catch (error) {
    if (error instanceof CathayManualCaptchaRejectedError) {
      throw new NeedsUserActionError(error.message);
    }
    throw error;
  }
  const saved = await updateConnectorEncryptedConfigIfCurrent(
    env.DB,
    connectorId,
    settings.encrypted_config,
    await encryptJson(
      {
        ...stripFields(stored, [
          ...CAPTCHA_CHALLENGE_FIELDS,
          ...OTP_CHALLENGE_FIELDS,
        ]),
        captchaBrowserSessionId: prepared.browserSessionId,
        captchaBrowserSessionExpiresAt: prepared.browserSessionExpiresAt,
        captchaDigitCount: prepared.captchaDigitCount,
      },
      configEncryptionKey(env),
    ),
  );
  if (!saved) {
    throw new NeedsUserActionError(
      "國泰世華設定在驗證期間已變更，請重新取得驗證碼。",
    );
  }
  return {
    captchaImage: prepared.captchaImage,
    expiresAt: prepared.browserSessionExpiresAt,
    digitCount: prepared.captchaDigitCount,
    captchaKind: "numeric" as const,
  };
}

export async function syncCathaybk(
  env: Env,
  trigger: SyncTrigger,
  overrides: CathaySyncOverrides = {},
): Promise<SyncOutcome> {
  const connectorId = "cathaybk";
  const scope = "all";
  const settings = await requireConnectorSettings(env.DB, connectorId);
  const stored = await decryptJson<Record<string, unknown>>(
    settings.encrypted_config,
    configEncryptionKey(env),
  );
  const config = parseCathaybkConfig({
    ...stored,
    ...parsePublicConnectorConfig(connectorId, settings.public_config),
    ...(trigger === "manual" ? overrides : {}),
  });

  if (trigger !== "manual" && config.browserSessionId) {
    throw new NeedsUserActionError(
      "國泰世華正在等待一次性驗證碼，排程同步不會在背景寄送驗證碼。",
    );
  }
  if (trigger !== "manual" || !overrides.captcha) {
    delete config.captcha;
    delete config.captchaBrowserSessionId;
    delete config.captchaBrowserSessionExpiresAt;
    delete config.captchaDigitCount;
  } else {
    // 使用人工圖形驗證碼開始登入時，不沿用舊的 OTP 工作階段。
    delete config.browserSessionId;
    delete config.browserSessionExpiresAt;
    delete config.otp;
    delete config.otpChannel;
    if (!config.captchaBrowserSessionId) {
      throw new NeedsUserActionError(
        "國泰世華圖形驗證碼已逾時，請重新取得驗證碼。",
      );
    }
  }

  console.log(
    `[sync] ${connectorId}/${scope}: starting trigger=${trigger} (cursor=${settings.sync_cursor ? "set" : "none"})`,
  );
  let result: Awaited<
    ReturnType<ReturnType<typeof createCathaybkConnector>["sync"]>
  >;
  try {
    result = await createCathaybkConnector(
      env.BROWSER,
      async (imageBytes, contentType, digitCount) => {
        try {
          return (
            await recognizeNumericCaptcha(
              env.AI,
              imageBytes,
              contentType,
              digitCount,
            )
          ).number;
        } catch (error) {
          // 辨識結果不符格式時尚未送出登入，可換新驗證碼重試；服務不可用則停止。
          if (error instanceof ValidateNumberOcrError) {
            throw new CaptchaUnreadableError();
          }
          throw error;
        }
      },
    ).sync(config, settings.sync_cursor ?? undefined);
  } catch (error) {
    const preservedCaptcha =
      trigger !== "manual" ? activeCaptchaChallengeFields(stored) : {};
    const cleaned: Record<string, unknown> = {
      ...stripFields(stored, CAPTCHA_CHALLENGE_FIELDS),
      ...preservedCaptcha,
    };
    const saveIfCurrent = async (nextConfig: Record<string, unknown>) => {
      const saved = await updateConnectorEncryptedConfigIfCurrent(
        env.DB,
        connectorId,
        settings.encrypted_config,
        await encryptJson(nextConfig, configEncryptionKey(env)),
      );
      if (!saved) {
        throw new ConnectorSettingsChangedError(
          "國泰世華設定在同步期間已變更，請重新同步。",
        );
      }
    };

    if (error instanceof CathayOtpChannelRequiredError) {
      delete cleaned.sessionCookies;
      delete cleaned.sessionExpiresAt;
      cleaned.browserSessionId = error.browserSessionId;
      cleaned.browserSessionExpiresAt = error.browserSessionExpiresAt;
      delete cleaned.otp;
      delete cleaned.otpChannel;
      await saveIfCurrent(cleaned);
      throw error;
    }

    if (error instanceof CathayOtpRequiredError) {
      cleaned.otpChannel = error.channel;
      delete cleaned.otp;
      await saveIfCurrent(cleaned);
      throw error;
    }

    if (error instanceof CathayOtpInvalidError) {
      delete cleaned.otp;
      await saveIfCurrent(cleaned);
      throw error;
    }

    // OTP submission, session expiry, and all other failures invalidate the
    // transient Browser session. A subsequent manual sync starts a new login.
    delete cleaned.browserSessionId;
    delete cleaned.browserSessionExpiresAt;
    delete cleaned.otp;
    delete cleaned.otpChannel;
    if (error instanceof CathayVerificationRequiredError) {
      delete cleaned.sessionCookies;
      delete cleaned.sessionExpiresAt;
    }
    await saveIfCurrent(cleaned);

    if (error instanceof CathayAutoCaptchaFailedError) {
      throw new ManualCaptchaRequiredError(error.message);
    }
    if (
      error instanceof CathayManualCaptchaRejectedError ||
      error instanceof CathayCaptchaSessionExpiredError
    ) {
      throw new NeedsUserActionError(error.message);
    }
    if (error instanceof CathayOtpSessionExpiredError) {
      throw error;
    }
    if (error instanceof CathayVerificationRequiredError) {
      throw new NeedsUserActionError(error.message);
    }
    throw error;
  }

  selectBankItems(result);
  const bankAccounts = result.bankAccounts ?? [];
  const bankBalanceSnapshots = result.bankBalanceSnapshots ?? [];
  const { transactions: bankTransactions, statements: depositMerges } =
    bankAccounts.some((account) =>
      account.sourceId.startsWith("bank:cathaybk:"),
    )
      ? await prepareCathayDeposits(env.DB, result.bankTransactions ?? [])
      : { transactions: result.bankTransactions ?? [], statements: [] };
  const creditCardBills = result.creditCardBills ?? [];
  const loanAccounts = bankAccounts.filter(
    (account) =>
      account.accountType === "loan" &&
      account.sourceId.startsWith("loan:cathaybk:"),
  );
  const loanSourceIds = new Set(
    loanAccounts.map((account) => account.sourceId),
  );
  const loanSnapshots = bankBalanceSnapshots.filter((snapshot) =>
    loanSourceIds.has(snapshot.accountId),
  );

  const now = new Date().toISOString();
  const records: SyncWriteRecord[] = [
    ...bankAccounts.map((account) =>
      bankAccountRecord(connectorId, account, now),
    ),
    ...bankBalanceSnapshots.map((snapshot) =>
      bankBalanceSnapshotRecord(connectorId, snapshot, now),
    ),
    ...bankTransactions.map((transaction) =>
      bankTransactionRecord(connectorId, transaction, now),
    ),
    ...creditCardBills.map((bill) =>
      creditCardBillRecord(connectorId, bill, now),
    ),
  ];
  const currentUnpaidBillIds = creditCardBills
    .filter((bill) => bill.isPaid === false && isCathayCurrentBill(bill.raw))
    .map((bill) => creditCardBillRecord(connectorId, bill, now).recordKey);
  const settingsGuard = {
    connectorId,
    encryptedConfig: settings.encrypted_config,
  } as const;
  const finalizeStatements: D1PreparedStatement[] = [];
  let persistedCursor: string | undefined;

  if (result.cursor) {
    const cursorState = splitConnectorCursorState(connectorId, result.cursor);
    persistedCursor = cursorState.safeCursor;
    const {
      browserSessionId: _browserSessionId,
      browserSessionExpiresAt: _browserSessionExpiresAt,
      otp: _otp,
      otpChannel: _otpChannel,
      captchaBrowserSessionId: _captchaBrowserSessionId,
      captchaBrowserSessionExpiresAt: _captchaBrowserSessionExpiresAt,
      captchaDigitCount: _captchaDigitCount,
      captcha: _captcha,
      ...reusableConfig
    } = config;
    const preservedCaptcha =
      trigger !== "manual" ? activeCaptchaChallengeFields(stored) : {};
    finalizeStatements.push(
      connectorStateStatement(
        env.DB,
        connectorId,
        await encryptConnectorConfig(env, connectorId, {
          ...reusableConfig,
          ...cursorState.secretState,
          ...preservedCaptcha,
        }),
        serializePublicConfig(connectorId, config),
        persistedCursor,
        now,
        settings.encrypted_config,
      ),
    );
  }

  const loanPersistenceCounts = {
    returnedLoanAccountCount: loanAccounts.length,
    submittedLoanAccountCount: loanAccounts.length,
    submittedLoanSnapshotCount: loanSnapshots.length,
  };
  logCathayLoanStage("persistence", "started", loanPersistenceCounts);
  let newRecords: SyncOutcome["newRecords"];
  try {
    newRecords = await persistStagedSyncWrite(env.DB, {
      records,
      settingsGuard,
      afterPromoteStatements: [
        ...(bankAccounts.length > 0
          ? [linkCanonicalBankAccountsStatement(env.DB, settingsGuard)]
          : []),
        ...(shouldWriteItem("loan") && result.loanOverviewComplete
          ? [
              deactivateMissingCathayLoanAccountsStatement(
                env.DB,
                bankAccounts
                  .filter(
                    (account) =>
                      account.accountType === "loan" &&
                      account.sourceId.startsWith("loan:cathaybk:"),
                  )
                  .map((account) => account.sourceId),
                now,
              ),
            ]
          : []),
        ...depositMerges,
        ...(shouldWriteItem("credit")
          ? reconcileCathayUnpaidCurrentBillStatements(
              env.DB,
              currentUnpaidBillIds,
            )
          : []),
      ],
      finalizeStatements,
    });
  } catch (error) {
    logCathayLoanStage("persistence", "failed", loanPersistenceCounts);
    throw error;
  }

  logCathayLoanStage("persistence", "success", loanPersistenceCounts);

  if (bankBalanceSnapshots.length > 0) {
    logCathayLoanStage("history_rebuild", "started", {
      snapshotCount: bankBalanceSnapshots.length,
    });
    try {
      await rebuildBankDepositHistory(env.DB, [dateFromIso(now)]);
    } catch (error) {
      logCathayLoanStage("history_rebuild", "failed", {
        snapshotCount: bankBalanceSnapshots.length,
      });
      throw error;
    }
    logCathayLoanStage("history_rebuild", "complete", {
      snapshotCount: bankBalanceSnapshots.length,
    });
  }

  console.log(
    `[sync] ${connectorId}/${scope}: accounts=${bankAccounts.length} loans=${loanAccounts.length} snapshots=${bankBalanceSnapshots.length} loan_snapshots=${loanSnapshots.length} transactions=${bankTransactions.length} bills=${creditCardBills.length} loan_overview=${result.loanOverviewComplete ? "complete" : "incomplete"}`,
  );

  return {
    success: true,
    connectorId,
    scope,
    records:
      bankAccounts.length +
      bankBalanceSnapshots.length +
      bankTransactions.length,
    newRecords,
    cursorUpdated: Boolean(
      persistedCursor && persistedCursor !== settings.sync_cursor,
    ),
  };
}
