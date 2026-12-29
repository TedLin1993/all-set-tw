import type { SyncEnv } from "../../features/sync/execution";
import { prepareUnbilledCardWrite } from "../../features/sync/card-unbilled-write";
import type { SyncTrigger } from "../../db";
import type { SyncOutcome } from "../../features/sync/types";
import { NeedsUserActionError } from "../../features/sync/errors";
import {
  requireConnectorSettings,
  encryptConnectorConfig,
  serializePublicConfig,
} from "../../features/sync/config";
import { decryptJson, encryptJson } from "../../platform/crypto";
import { configEncryptionKey } from "../../platform/config";
import {
  parseHncbApiData,
  parseHncbConfig,
  hncbCardLast4FromSourceId,
  HNCB_CARD_TX_SOURCE_PATTERN,
  type HncbData,
} from "./protocol";
import {
  createHncbApiConnector,
  prepareHncbApiCaptcha,
  HncbConnectionError,
  HncbVerificationRequiredError,
} from "./mobile-api";
import { CaptchaUnreadableError } from "../captcha-retry";
import {
  updateConnectorEncryptedConfig,
  updateConnectorEncryptedConfigIfCurrent,
  connectorStateStatement,
  linkCanonicalBankAccountsStatement,
} from "../../features/sync/connector-repository";
import {
  reconcileHncbCreditAccountStatements,
  reconcileHncbSingleCardSummaryAccountStatements,
} from "./repository";
import {
  parsePublicConnectorConfig,
  splitConnectorCursorState,
} from "../../features/sync/connector-state";
import {
  recognizeNumericCaptcha,
  ValidateNumberOcrError,
} from "../../features/ocr/service";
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

export type HncbSyncOverrides = {
  captcha?: string;
};

/** 舊網銀瀏覽器路徑的殘留欄位，寫回設定時一併清除。 */
const LEGACY_BROWSER_FIELDS = [
  "loginMode",
  "sessionCookies",
  "sessionCreatedAt",
  "browserSessionId",
  "browserSessionExpiresAt",
  "captchaDigitCount",
] as const;

function stripLegacyBrowserFields(
  stored: Record<string, unknown>,
): Record<string, unknown> {
  const cleaned = { ...stored };
  for (const field of LEGACY_BROWSER_FIELDS) delete cleaned[field];
  return cleaned;
}

export async function prepareHncbCaptchaSession(env: SyncEnv) {
  const connectorId = "hncb";
  const settings = await requireConnectorSettings(env.DB, connectorId);
  const stored = await decryptJson<Record<string, unknown>>(
    settings.encrypted_config,
    configEncryptionKey(env),
  );
  const publicStored = settings.public_config
    ? JSON.parse(settings.public_config)
    : {};
  const config = parseHncbConfig({ ...stored, ...publicStored });
  // App API 人工驗證碼：握手取圖，pendingSession 短暫加密保存供接續登入。
  if (!config.deviceCode) config.deviceCode = crypto.randomUUID();
  if (!config.randomNumber) config.randomNumber = crypto.randomUUID();
  const prepared = await prepareHncbApiCaptcha(config);
  await updateConnectorEncryptedConfig(
    env.DB,
    connectorId,
    await encryptJson(
      {
        ...stripLegacyBrowserFields(stored),
        deviceCode: config.deviceCode,
        randomNumber: config.randomNumber,
        pendingSession: prepared.pendingSession,
        pendingSessionExpiresAt: prepared.pendingSessionExpiresAt,
      },
      configEncryptionKey(env),
    ),
  );
  return {
    captchaImage: prepared.captchaImage,
    expiresAt: prepared.pendingSessionExpiresAt,
    digitCount: 4,
    captchaKind: "numeric" as const,
  };
}

export async function syncHncb(
  env: SyncEnv,
  trigger: SyncTrigger,
  overrides: HncbSyncOverrides = {},
): Promise<SyncOutcome> {
  const connectorId = "hncb";
  const scope = "all";
  const settings = await requireConnectorSettings(env.DB, connectorId);
  const stored = await decryptJson<Record<string, unknown>>(
    settings.encrypted_config,
    configEncryptionKey(env),
  );
  const config = parseHncbConfig({
    ...stored,
    ...parsePublicConnectorConfig(connectorId, settings.public_config),
    ...overrides,
  });

  console.log(
    `[sync] ${connectorId}/${scope}: starting trigger=${trigger} (cursor=${settings.sync_cursor ? "set" : "none"})`,
  );

  // App API 裝置識別在任何銀行請求前產生並持久化，避免每次同步都是新裝置。
  let encryptedConfig = settings.encrypted_config;
  if (!config.deviceCode || !config.randomNumber) {
    config.deviceCode ??= crypto.randomUUID();
    config.randomNumber ??= crypto.randomUUID();
    const next = await encryptConnectorConfig(env, connectorId, config);
    if (
      await updateConnectorEncryptedConfigIfCurrent(
        env.DB,
        connectorId,
        encryptedConfig,
        next,
      )
    ) {
      encryptedConfig = next;
    }
  }

  let result: HncbData & { cursor?: string };
  try {
    const apiResult = await createHncbApiConnector(
      undefined,
      overrides.captcha
        ? undefined
        : async (imageBytes, contentType) => {
            try {
              return (
                await recognizeNumericCaptcha(
                  env.AI,
                  imageBytes,
                  contentType,
                  4,
                )
              ).number;
            } catch (error) {
              if (error instanceof ValidateNumberOcrError) {
                throw new CaptchaUnreadableError();
              }
              throw new HncbVerificationRequiredError(
                "華南銀行驗證碼無法自動辨識，請改用人工輸入。",
              );
            }
          },
    ).sync(config, settings.sync_cursor ?? undefined, {
      signal: env.syncSignal,
    });
    const payloads = apiResult.payloads;
    result = {
      ...parseHncbApiData({
        depositHome: payloads.depositOverview,
        foreignDepositHome: payloads.foreignDepositOverview,
        cardHome: payloads.creditCardOverview,
        unbilled: payloads.creditCardUnbilled,
        bills: payloads.creditCardBills,
        loanHome: payloads.loans,
      }),
      cursor: apiResult.cursor,
    };
    if (
      result.bankAccounts.length === 0 &&
      result.bankTransactions.length === 0 &&
      result.creditCardBills.length === 0
    ) {
      throw new HncbConnectionError(
        "華南銀行 App API 未回傳可解析的帳戶資料。",
      );
    }
  } catch (error) {
    const cleaned = stripLegacyBrowserFields(stored);
    delete cleaned.captcha;
    delete cleaned.pendingSession;
    delete cleaned.pendingSessionExpiresAt;
    if (config.deviceCode) cleaned.deviceCode = config.deviceCode;
    if (config.randomNumber) cleaned.randomNumber = config.randomNumber;
    await updateConnectorEncryptedConfig(
      env.DB,
      connectorId,
      await encryptJson(cleaned, configEncryptionKey(env)),
    );
    if (error instanceof HncbVerificationRequiredError) {
      throw new NeedsUserActionError(error.message);
    }
    throw error;
  }

  const bankAccounts = result.bankAccounts ?? [];
  const bankBalanceSnapshots = result.bankBalanceSnapshots ?? [];
  const bankTransactions = result.bankTransactions ?? [];
  const creditCardBills = result.creditCardBills ?? [];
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

  let persistedCursor: string | undefined;
  const finalizeStatements: D1PreparedStatement[] = [];
  if (result.cursor) {
    const cursorState = splitConnectorCursorState(connectorId, result.cursor);
    persistedCursor = cursorState.safeCursor;
    const {
      captcha: _captcha,
      pendingSession: _pendingSession,
      pendingSessionExpiresAt: _pendingSessionExpiresAt,
      ...reusableConfig
    } = config;
    finalizeStatements.push(
      connectorStateStatement(
        env.DB,
        connectorId,
        await encryptConnectorConfig(env, connectorId, {
          ...reusableConfig,
          ...cursorState.secretState,
        }),
        serializePublicConfig(connectorId, config),
        persistedCursor,
        now,
      ),
    );
  }

  const prepared = await prepareUnbilledCardWrite(
    env.DB,
    connectorId,
    records,
    {
      // 同時涵蓋 v2 與 v3，防降級與跨 ID 合併才對新舊交易都有效。
      sourcePattern: HNCB_CARD_TX_SOURCE_PATTERN,
      cardId: (row) => hncbCardLast4FromSourceId(row.source_id),
      // 未出帳頁抓取或解析未確認完整時，僅寫入帳單、不做跨 ID 合併，避免誤刪既有未出帳列。
      mergeAcrossIds: result.cardUnbilledComplete === true,
      // 只合併進本次取得的帳單列：帳單查詢失敗回空清單時，保留已離開
      // 未出帳的舊列，不誤合併進既有同日同額已出帳的另一筆消費。
      mergeIntoIncomingBilledOnly: true,
    },
  );
  const newRecords = await persistStagedSyncWrite(env.DB, {
    records: prepared.records,
    afterPromoteStatements: [
      ...prepared.afterPromoteStatements,
      ...reconcileHncbCreditAccountStatements(env.DB, {
        // 舊版交易只合併進本次確實取得的清單：帳單須為本次取得的期別，
        // 未出帳須確認完整；缺乏依據時保留原交易不強制合併。
        fetchedBillPeriods: creditCardBills.map((bill) => bill.billingPeriod),
        unbilledComplete: result.cardUnbilledComplete === true,
      }),
      ...reconcileHncbSingleCardSummaryAccountStatements(env.DB),
      ...(bankAccounts.length > 0
        ? [linkCanonicalBankAccountsStatement(env.DB)]
        : []),
    ],
    finalizeStatements,
  });

  if (bankBalanceSnapshots.length > 0) {
    await rebuildBankDepositHistory(env.DB, [dateFromIso(now)]);
  }

  return {
    success: true,
    connectorId,
    scope,
    records:
      bankAccounts.length +
      bankBalanceSnapshots.length +
      bankTransactions.length +
      creditCardBills.length,
    newRecords,
    cursorUpdated: Boolean(
      persistedCursor && persistedCursor !== settings.sync_cursor,
    ),
  };
}
