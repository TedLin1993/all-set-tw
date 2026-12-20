import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestD1 } from "../../helpers/d1";
import { decryptJson, encryptJson } from "../../../src/platform/crypto";
import type { Env } from "../../../src/platform/env";
import type { SyncEnv } from "../../../src/features/sync/execution";
import {
  ConnectorSettingsChangedError,
  ManualCaptchaRequiredError,
  NeedsUserActionError,
} from "../../../src/features/sync/errors";
import {
  bankAccountRecord,
  creditCardBillRecord,
} from "../../../src/features/sync/record-mapper";
import { persistStagedSyncWrite } from "../../../src/features/sync/persistence";

const mocks = vi.hoisted(() => ({
  createCathaybkConnector: vi.fn(),
  prepareCathayCaptcha: vi.fn(),
}));

vi.mock("../../../src/sources/cathaybk/connector", async () => {
  const actual = await vi.importActual<
    typeof import("../../../src/sources/cathaybk/connector")
  >("../../../src/sources/cathaybk/connector");
  return {
    ...actual,
    createCathaybkConnector: mocks.createCathaybkConnector,
    prepareCathayCaptcha: mocks.prepareCathayCaptcha,
  };
});

import {
  CathayAutoCaptchaFailedError,
  CathayManualCaptchaRejectedError,
} from "../../../src/sources/cathaybk/connector";
import {
  prepareCathayCaptchaSession,
  syncCathaybk,
} from "../../../src/sources/cathaybk/sync";

let harness: Awaited<ReturnType<typeof createTestD1>>;
let env: Env;
const key = "synthetic-test-encryption-key";
const createdAt = "2026-10-09T00:00:00.000Z";
const depositSourceId = "deposit:cathaybk:checking:1234";
const visibleLoanSourceId = "loan:cathaybk:0000000000000002";
const missingLoanSourceId = "loan:cathaybk:0000000000000001";

function account(
  sourceId: string,
  accountType: "savings" | "loan",
): Parameters<typeof bankAccountRecord>[1] {
  return {
    sourceId,
    institutionName: "國泰世華銀行",
    accountName: accountType === "loan" ? "房屋貸款" : "活期存款",
    accountType,
    ...(accountType === "loan" ? { loanCategory: "housing" as const } : {}),
    currency: "TWD",
    raw: {},
  };
}

function connectorResult(
  loanOverviewComplete: boolean,
  creditCardBills: ReturnType<typeof bill>[] = [],
) {
  return {
    records: [],
    loanOverviewComplete,
    bankAccounts: [
      account(depositSourceId, "savings"),
      account(visibleLoanSourceId, "loan"),
    ],
    bankBalanceSnapshots: [
      {
        accountId: depositSourceId,
        sourceId: `${depositSourceId}:${createdAt}`,
        balance: 250_000,
        currency: "TWD",
        asOfAt: createdAt,
        raw: {},
      },
      {
        accountId: visibleLoanSourceId,
        sourceId: `${visibleLoanSourceId}:${createdAt}`,
        balance: -1_000_000,
        currency: "TWD",
        asOfAt: createdAt,
        raw: {},
      },
    ],
    bankTransactions: [],
    creditCardBills,
  };
}

function bill(
  billingPeriod: string,
  overrides: Partial<{
    isPaid: boolean;
    raw: unknown;
    statementAmount: number;
    minimumPayment: number;
    paidAmount: number;
    sourceId: string;
    omitAmounts: boolean;
  }> = {},
) {
  return {
    accountId: "card:1",
    sourceId: overrides.sourceId ?? `seed:${billingPeriod}`,
    billingPeriod,
    ...(overrides.omitAmounts
      ? {}
      : {
          statementAmount: overrides.statementAmount ?? 100,
          minimumPayment: overrides.minimumPayment ?? 10,
          paidAmount: overrides.paidAmount ?? 100,
        }),
    isPaid: overrides.isPaid,
    currency: "TWD",
    raw: overrides.raw,
  };
}

async function seedPreviouslyKnownLoan() {
  await persistStagedSyncWrite(env.DB, {
    records: [
      bankAccountRecord(
        "cathaybk",
        account(missingLoanSourceId, "loan"),
        createdAt,
      ),
    ],
  });
}

async function runSync(
  loanOverviewComplete: boolean,
  creditCardBills: ReturnType<typeof bill>[] = [],
) {
  mocks.createCathaybkConnector.mockReturnValue({
    sync: vi
      .fn()
      .mockResolvedValue(
        connectorResult(loanOverviewComplete, creditCardBills),
      ),
  });
  return syncCathaybk(env, "manual");
}

async function bankAccountState(sourceId: string) {
  return env.DB.prepare(
    "SELECT source_id AS sourceId, account_type AS accountType, inactive_at AS inactiveAt FROM bank_accounts WHERE source_id = ?",
  )
    .bind(sourceId)
    .first<{
      sourceId: string;
      accountType: string;
      inactiveAt: string | null;
    }>();
}

beforeEach(async () => {
  vi.clearAllMocks();
  harness = await createTestD1();
  env = { DB: harness.binding, CONFIG_ENCRYPTION_KEY: key } as Env;
  const encrypted = await encryptJson(
    { userId: "A123456789", account: "syntheticacct", password: "synthetic" },
    key,
  );
  await env.DB.prepare(
    "INSERT INTO connector_settings(id, connector_id, encrypted_config, created_at, updated_at) VALUES(?, ?, ?, ?, ?)",
  )
    .bind("cathaybk", "cathaybk", encrypted, createdAt, createdAt)
    .run();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
}, 60_000);

afterEach(async () => {
  vi.restoreAllMocks();
  await harness?.mf.dispose();
}, 60_000);

describe("Cathay incomplete loan overview persistence", () => {
  it("saves deposits and visible loans but preserves previously known loans", async () => {
    await seedPreviouslyKnownLoan();

    const outcome = await runSync(false);

    expect(outcome.success).toBe(true);
    expect(await bankAccountState(depositSourceId)).toMatchObject({
      accountType: "savings",
      inactiveAt: null,
    });
    expect(await bankAccountState(visibleLoanSourceId)).toMatchObject({
      accountType: "loan",
      inactiveAt: null,
    });
    expect(await bankAccountState(missingLoanSourceId)).toMatchObject({
      accountType: "loan",
      inactiveAt: null,
    });
    const summary = vi
      .mocked(console.log)
      .mock.calls.map(([message]) => String(message))
      .find((message) => message.startsWith("[sync] cathaybk/all: accounts="));
    expect(summary).toContain(
      "accounts=2 loans=1 snapshots=2 loan_snapshots=1 transactions=0 bills=0 loan_overview=incomplete",
    );
    const serializedLogs = vi
      .mocked(console.log)
      .mock.calls.map(([message]) => String(message))
      .join("\n");
    expect(serializedLogs).not.toContain('"event":"cathaybk_loan_stage"');
    expect(serializedLogs).not.toContain(
      '"event":"cathaybk_loan_parse_success"',
    );
    expect(
      await env.DB.prepare(
        "SELECT balance FROM bank_balance_snapshots WHERE source_id = ?",
      )
        .bind(`${depositSourceId}:${createdAt}`)
        .first("balance"),
    ).toBe(250_000);
    expect(
      await env.DB.prepare(
        "SELECT balance FROM bank_balance_snapshots WHERE source_id = ?",
      )
        .bind(`${visibleLoanSourceId}:${createdAt}`)
        .first("balance"),
    ).toBe(-1_000_000);
  });

  it("deactivates missing loans only when the overview is complete", async () => {
    await seedPreviouslyKnownLoan();

    await runSync(true);

    expect(await bankAccountState(missingLoanSourceId)).toMatchObject({
      accountType: "loan",
      inactiveAt: expect.any(String),
    });
  });
});

describe("Cathay current unpaid bill reconciliation", () => {
  it("repairs only explicit current unpaid bills and preserves zero values", async () => {
    const periods = ["2026-09", "2026-08", "2026-07", "2026-06", "2026-05"];
    await persistStagedSyncWrite(env.DB, {
      records: [
        bankAccountRecord(
          "cathaybk",
          {
            sourceId: "card:1",
            institutionName: "國泰世華銀行",
            accountName: "信用卡",
            accountType: "credit",
            currency: "TWD",
            raw: {},
          },
          createdAt,
        ),
        ...periods.map((period) =>
          creditCardBillRecord(
            "cathaybk",
            bill(period, { isPaid: true }),
            createdAt,
          ),
        ),
      ],
    });

    const firstBills = [
      bill("2026-09", {
        isPaid: false,
        raw: { source: "C_BILL_Q_RecentBillInfo" },
        statementAmount: 0,
        minimumPayment: 0,
        paidAmount: 0,
        sourceId: "current-source",
      }),
      bill("2026-08", { raw: { source: "C_BILL_Q_RecentBillInfo" } }),
      bill("2026-07", {
        isPaid: true,
        raw: { source: "C_BILL_Q_RecentBillInfo" },
      }),
      bill("2026-06", { isPaid: false, raw: { source: "history" } }),
      bill("2026-05", { isPaid: false }),
    ];
    await runSync(false, firstBills);

    const rows = await env.DB.prepare(
      "SELECT id, billing_period, source_id, statement_amount, minimum_payment, paid_amount, is_paid FROM credit_card_bills ORDER BY billing_period DESC",
    ).all<{
      id: string;
      billing_period: string;
      source_id: string;
      statement_amount: number | null;
      minimum_payment: number | null;
      paid_amount: number | null;
      is_paid: number | null;
    }>();
    expect(rows.results).toEqual([
      {
        id: "cathaybk:card:1:2026-09",
        billing_period: "2026-09",
        source_id: "current-source",
        statement_amount: 0,
        minimum_payment: 0,
        paid_amount: 0,
        is_paid: 0,
      },
      expect.objectContaining({ billing_period: "2026-08", is_paid: 1 }),
      expect.objectContaining({ billing_period: "2026-07", is_paid: 1 }),
      expect.objectContaining({ billing_period: "2026-06", is_paid: 1 }),
      expect.objectContaining({ billing_period: "2026-05", is_paid: 1 }),
    ]);

    await runSync(false, [
      bill("2026-09", {
        sourceId: "current-source-again",
        raw: { source: "C_BILL_Q_RecentBillInfo" },
        omitAmounts: true,
      }),
    ]);

    expect(
      await env.DB.prepare(
        "SELECT source_id, statement_amount, minimum_payment, paid_amount, is_paid FROM credit_card_bills WHERE id = ?",
      )
        .bind("cathaybk:card:1:2026-09")
        .first(),
    ).toEqual({
      source_id: "current-source-again",
      statement_amount: 0,
      minimum_payment: 0,
      paid_amount: 0,
      is_paid: 0,
    });
  });
});

describe("Cathay manual captcha fallback", () => {
  async function storedConfig() {
    const row = await env.DB.prepare(
      "SELECT encrypted_config FROM connector_settings WHERE connector_id = 'cathaybk'",
    ).first<{ encrypted_config: string }>();
    return decryptJson<Record<string, unknown>>(row!.encrypted_config, key);
  }

  it("自動辨識耗盡時轉為 ManualCaptchaRequiredError 並保留信任裝置 cookie", async () => {
    const sessionExpiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const encrypted = await encryptJson(
      {
        userId: "A123456789",
        account: "syntheticacct",
        password: "synthetic",
        sessionCookies: '[{"name":"CUB.eBank.DeviceId","value":"trusted"}]',
        sessionExpiresAt,
      },
      key,
    );
    await env.DB.prepare(
      "UPDATE connector_settings SET encrypted_config = ? WHERE connector_id = 'cathaybk'",
    )
      .bind(encrypted)
      .run();

    mocks.createCathaybkConnector.mockReturnValue({
      sync: vi
        .fn()
        .mockRejectedValue(
          new CathayAutoCaptchaFailedError(
            "國泰世華自動登入已送出 3 次，驗證碼仍遭拒絕，請改用人工驗證。",
          ),
        ),
    });

    await expect(syncCathaybk(env, "manual")).rejects.toBeInstanceOf(
      ManualCaptchaRequiredError,
    );
    expect(await storedConfig()).toMatchObject({
      sessionCookies: '[{"name":"CUB.eBank.DeviceId","value":"trusted"}]',
      sessionExpiresAt,
    });
  });

  it("準備人工驗證碼保存暫時工作階段，排程同步不沿用且不覆蓋，錯誤時清除工作階段但保留信任裝置", async () => {
    const sessionExpiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const captchaExpiresAt = new Date(Date.now() + 120_000).toISOString();
    const encrypted = await encryptJson(
      {
        userId: "A123456789",
        account: "syntheticacct",
        password: "synthetic",
        sessionCookies: '[{"name":"CUB.eBank.DeviceId","value":"trusted"}]',
        sessionExpiresAt,
      },
      key,
    );
    await env.DB.prepare(
      "UPDATE connector_settings SET encrypted_config = ? WHERE connector_id = 'cathaybk'",
    )
      .bind(encrypted)
      .run();

    mocks.prepareCathayCaptcha.mockResolvedValue({
      browserSessionId: "captcha-session-1",
      browserSessionExpiresAt: captchaExpiresAt,
      captchaDigitCount: 5,
      captchaImage: "data:image/png;base64,AAAA",
    });

    const prepared = await prepareCathayCaptchaSession(
      env as unknown as SyncEnv,
    );
    expect(prepared).toEqual({
      captchaImage: "data:image/png;base64,AAAA",
      expiresAt: captchaExpiresAt,
      digitCount: 5,
      captchaKind: "numeric",
    });
    expect(await storedConfig()).toMatchObject({
      sessionCookies: '[{"name":"CUB.eBank.DeviceId","value":"trusted"}]',
      captchaBrowserSessionId: "captcha-session-1",
      captchaBrowserSessionExpiresAt: captchaExpiresAt,
      captchaDigitCount: 5,
    });

    // 排程同步不得沿用人工驗證碼工作階段，寫回設定時也保留尚未到期的工作階段。
    const scheduledSync = vi.fn().mockResolvedValue({
      ...connectorResult(false),
      cursor: JSON.stringify({
        sessionCookies: '[{"name":"CUB.eBank.DeviceId","value":"trusted"}]',
        sessionExpiresAt,
        syncedAt: new Date().toISOString(),
      }),
    });
    mocks.createCathaybkConnector.mockReturnValue({ sync: scheduledSync });
    await syncCathaybk(env, "scheduled");
    expect(scheduledSync.mock.calls[0]?.[0]).not.toHaveProperty(
      "captchaBrowserSessionId",
    );
    expect(await storedConfig()).toMatchObject({
      captchaBrowserSessionId: "captcha-session-1",
      captchaBrowserSessionExpiresAt: captchaExpiresAt,
      captchaDigitCount: 5,
    });

    // 同步期間設定若已變更，排程寫回不可把舊的 CAPTCHA 工作階段寫回覆蓋新設定。
    const updatedEncrypted = await encryptJson(
      {
        userId: "A123456789",
        account: "updatedacct",
        password: "new-password",
      },
      key,
    );
    mocks.createCathaybkConnector.mockReturnValue({
      sync: vi.fn().mockImplementation(async () => {
        await env.DB.prepare(
          "UPDATE connector_settings SET encrypted_config = ? WHERE connector_id = 'cathaybk'",
        )
          .bind(updatedEncrypted)
          .run();
        return {
          ...connectorResult(false),
          cursor: JSON.stringify({
            sessionCookies: '[{"name":"CUB.eBank.DeviceId","value":"trusted"}]',
            sessionExpiresAt,
            syncedAt: new Date().toISOString(),
          }),
        };
      }),
    });
    await expect(syncCathaybk(env, "scheduled")).rejects.toBeInstanceOf(
      ConnectorSettingsChangedError,
    );
    const afterConcurrentUpdate = await storedConfig();
    expect(afterConcurrentUpdate).toMatchObject({
      account: "updatedacct",
      password: "new-password",
    });
    expect(afterConcurrentUpdate).not.toHaveProperty("captchaBrowserSessionId");

    // 還原含工作階段的設定後，驗證人工驗證碼被拒絕時清除暫時工作階段但保留信任裝置。
    await env.DB.prepare(
      "UPDATE connector_settings SET encrypted_config = ? WHERE connector_id = 'cathaybk'",
    )
      .bind(
        await encryptJson(
          {
            userId: "A123456789",
            account: "syntheticacct",
            password: "synthetic",
            sessionCookies: '[{"name":"CUB.eBank.DeviceId","value":"trusted"}]',
            sessionExpiresAt,
            captchaBrowserSessionId: "captcha-session-1",
            captchaBrowserSessionExpiresAt: captchaExpiresAt,
            captchaDigitCount: 5,
          },
          key,
        ),
      )
      .run();
    mocks.createCathaybkConnector.mockReturnValue({
      sync: vi
        .fn()
        .mockRejectedValue(
          new CathayManualCaptchaRejectedError(
            "國泰世華圖形驗證碼輸入錯誤，請重新取得驗證碼。",
          ),
        ),
    });
    await expect(
      syncCathaybk(env, "manual", { captcha: "12345" }),
    ).rejects.toBeInstanceOf(NeedsUserActionError);
    const afterFailure = await storedConfig();
    expect(afterFailure).toMatchObject({
      sessionCookies: '[{"name":"CUB.eBank.DeviceId","value":"trusted"}]',
    });
    expect(afterFailure).not.toHaveProperty("captchaBrowserSessionId");
    expect(afterFailure).not.toHaveProperty("captcha");
  });
});
