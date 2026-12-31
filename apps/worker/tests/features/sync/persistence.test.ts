import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { unstable_splitSqlQuery } from "wrangler";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestD1 } from "../../helpers/d1";
import { calculateCurrentFinancialSnapshot } from "../../../src/features/sync/reports/repository";
import {
  persistStagedSyncWrite,
  promoteStagedSyncWrite,
  replaceStagedSyncWriteRecords,
  stageSyncWriteRecords,
  type SyncWriteRecord,
} from "../../../src/features/sync/persistence";
import {
  ConnectorSettingsChangedError,
  isUserActionError,
} from "../../../src/features/sync/errors";
import {
  connectorStateStatement,
  updateConnectorEncryptedConfigIfCurrent,
  linkCanonicalBankAccountsStatement,
} from "../../../src/features/sync/connector-repository";
import { deactivateMissingCathayLoanAccountsStatement } from "../../../src/sources/cathaybk/repository";
import {
  bankAccountRecord,
  bankBalanceSnapshotRecord,
  bankTransactionRecord,
  creditCardBillRecord,
} from "../../../src/features/sync/record-mapper";
import { prepareTaishinAuthorizationWrite } from "../../../src/sources/taishin/authorizations";
import { prepareEsunAuthorizationWrite } from "../../../src/sources/esun/authorizations";
import { reconcileEsunCreditAccountStatements } from "../../../src/sources/esun/repository";
import { prepareSinopacAuthorizationWrite } from "../../../src/sources/sinopac/authorizations";
import { prepareCtbcAuthorizationWrite } from "../../../src/sources/ctbc/authorizations";
import { parseNextbankMainAccount } from "../../../src/sources/nextbank/protocol";
import { prepareNextbankTransactionWrite } from "../../../src/sources/nextbank/transactions";
import { prepareCardAuthorizationWrite } from "../../../src/features/sync/card-authorization-write";
import { prepareUnbilledCardWrite } from "../../../src/features/sync/card-unbilled-write";
import { parseFirstbankData } from "../../../src/sources/firstbank/protocol";
import {
  alignStoredFirstbankCardTransactionIds,
  consolidateFirstbankCreditAccounts,
  firstbankCardId,
} from "../../../src/sources/firstbank/repository";
import {
  parseChbData,
  type ChbPayloads,
} from "../../../src/sources/chb/protocol";
import { deactivateMissingChbLoanAccountsStatement } from "../../../src/sources/chb/repository";
import { parseHncbApiData } from "../../../src/sources/hncb/protocol";
import { normalizeTdccSnapshot } from "../../../src/sources/tdcc/protocol";
import { absentTdccTimeDepositRecords } from "../../../src/sources/tdcc/sync";
import { parseMegabankData } from "../../../src/sources/megabank/protocol";
import {
  parseCathayCurrentBills,
  parseCathayHistoryBills,
} from "../../../src/sources/cathaybk/connector";
import {
  parseTaishinCreditCardData,
  type TaishinCreditCardData,
  type TaishinCreditCardPayloads,
} from "../../../src/sources/taishin/protocol";
import {
  fetchTaishinDeposits,
  TaishinDepositNoPermissionError,
  type TaishinDepositData,
} from "../../../src/sources/taishin/deposit-protocol";
import {
  listBankAccounts,
  listBankTransactions,
} from "../../../src/features/bank/repository";
import {
  clearPaymentAccount,
  getBankAccounts,
  getBankPage,
  setPaymentAccount,
} from "../../../src/features/bank/service";
import {
  BankAccountNotFoundError,
  InvalidPaymentAccountError,
} from "../../../src/features/bank/payment-accounts";
import type { AutopayAccountHint } from "../../../src/sources/financial-types";
import { depositAccountName } from "../../../src/sources/deposit-account-name";
import { rebuildBankDepositHistory } from "../../../src/features/net-worth/service";
import {
  bankNow,
  bill as taishinBill,
  depositRequest,
  emptyRealtime,
  emptyUnbilled,
  realtime,
  unbilled,
} from "../../sources/taishin/fixtures/bank-data";

const taishinBase: TaishinCreditCardPayloads = {
  summary: { error: null, value: {} },
  bills: [],
  realtime: emptyRealtime,
  unbilled: emptyUnbilled,
};
function taishinRecords(data: TaishinCreditCardData | TaishinDepositData) {
  return [
    ...data.bankAccounts.map((row) => bankAccountRecord("taishin", row, now)),
    ...data.bankBalanceSnapshots.map((row) =>
      bankBalanceSnapshotRecord("taishin", row, now),
    ),
    ...data.bankTransactions.map((row) =>
      bankTransactionRecord("taishin", row, now),
    ),
  ];
}

const now = "2026-09-01T10:30:00+08:00";
const account: SyncWriteRecord = {
  entityType: "bank_account",
  recordKey: "sinopac:card",
  payload: {
    id: "sinopac:card",
    connector_id: "sinopac",
    source_id: "card",
    account_type: "credit",
    currency: "TWD",
    raw_payload: "{}",
    created_at: now,
    updated_at: now,
  },
};
function transaction(status: "pending" | "posted"): SyncWriteRecord {
  return {
    entityType: "bank_transaction",
    recordKey: "sinopac:purchase",
    payload: {
      id: "sinopac:purchase",
      connector_id: "sinopac",
      account_id: account.recordKey,
      source_id: "purchase",
      amount: -252,
      currency: "TWD",
      authorized_at: status === "pending" ? now : "2026-09-01",
      posted_date: status === "posted" ? "2026-09-03" : null,
      status,
      raw_payload: JSON.stringify({ status }),
      created_at: now,
      updated_at: now,
    },
  };
}

describe("同步資料完整性（隔離 D1）", () => {
  let harness: Awaited<ReturnType<typeof createTestD1>>;
  let db: D1Database;
  beforeAll(async () => {
    harness = await createTestD1();
    db = harness.binding;
  }, 60_000);
  afterAll(async () => {
    await harness?.mf.dispose();
  });
  beforeEach(async () => {
    await db.batch([
      ...[
        "recurring_expense_snapshot",
        "manual_recurring_expenses",
        "bank_transaction_preferences",
        "invoice_transaction_preferences",
        "classification_overrides",
        "invoices",
        "bank_balance_snapshots",
        "credit_card_bills",
        "bank_transactions",
        "bank_accounts",
        "bank_account_payment_accounts",
        "sync_write_staging",
        "connector_settings",
      ].map((table) => db.prepare(`DELETE FROM ${table}`)),
      db.prepare(
        "INSERT INTO connector_settings (id, connector_id, encrypted_config, sync_cursor, created_at, updated_at) VALUES ('sinopac', 'sinopac', 'old-config', 'old-cursor', 't', 't')",
      ),
    ]);
  });

  async function taishinSettings() {
    await db
      .prepare(
        "INSERT INTO connector_settings (id, connector_id, encrypted_config, sync_cursor, created_at, updated_at) VALUES ('taishin', 'taishin', 'config', 'old-cursor', 't', 't')",
      )
      .run();
  }
  async function writeTaishin(
    data: TaishinCreditCardData | TaishinDepositData,
  ) {
    const prepared = await prepareTaishinAuthorizationWrite(
      db,
      taishinRecords(data),
      "config",
    );
    return persistStagedSyncWrite(db, {
      records: prepared.records,
      settingsGuard: { connectorId: "taishin", encryptedConfig: "config" },
      afterPromoteStatements: [
        ...prepared.afterPromoteStatements,
        linkCanonicalBankAccountsStatement(db, {
          connectorId: "taishin",
          encryptedConfig: "config",
        }),
      ],
    });
  }

  it("貸款六個 mapper 欄位經 insert/update 後可由 bank API 查詢", async () => {
    const sourceId = "loan:cathaybk:0000000000000001";
    const accountRecord = (
      loanCategory: "housing" | "personal" | "other",
      rate: number,
    ) =>
      bankAccountRecord(
        "cathaybk",
        {
          sourceId,
          institutionName: "國泰世華銀行",
          accountName: "房屋貸款",
          accountType: "loan",
          loanCategory,
          loanInterestRate: rate,
          currency: "TWD",
        },
        now,
      );
    const snapshotRecord = (
      paymentAmount: number,
      paymentStatus: "scheduled" | "collection_incomplete",
      installmentsPaid: number,
      installmentsTotal: number,
    ) =>
      bankBalanceSnapshotRecord(
        "cathaybk",
        {
          accountId: sourceId,
          sourceId: "overview:current",
          balance: -7_654_321,
          currency: "TWD",
          loanPaymentAmount: paymentAmount,
          loanPaymentStatus: paymentStatus,
          loanInstallmentsPaid: installmentsPaid,
          loanInstallmentsTotal: installmentsTotal,
          asOfAt: now,
        },
        now,
      );

    await persistStagedSyncWrite(db, {
      records: [
        accountRecord("housing", 1.75),
        snapshotRecord(123_456, "scheduled", 17, 180),
      ],
    });
    await persistStagedSyncWrite(db, {
      records: [
        accountRecord("other", 2.25),
        snapshotRecord(234_567, "collection_incomplete", 18, 180),
      ],
    });

    const page = await getBankPage(db, 20);
    expect(page.accounts).toEqual([
      expect.objectContaining({
        accountType: "loan",
        loanCategory: "other",
        loanInterestRate: 2.25,
        balance: -7_654_321,
        loanPaymentAmount: 234_567,
        loanPaymentStatus: "collection_incomplete",
        loanInstallmentsPaid: 18,
        loanInstallmentsTotal: 180,
      }),
    ]);
  });

  it("扣款帳戶：銀行未取得時保留、明確結果才覆寫，手動設定優先且只採唯一對應", async () => {
    const deposit = (sourceId: string) =>
      bankAccountRecord(
        "fubon",
        {
          sourceId,
          institutionName: "台北富邦銀行",
          accountName: "活儲存款 末四碼 4321",
          accountType: "savings",
          currency: "TWD",
        },
        now,
      );
    const card = (autopayAccount?: AutopayAccountHint | null) =>
      bankAccountRecord(
        "fubon",
        {
          sourceId: "credit:fubon:TWD",
          institutionName: "台北富邦銀行",
          accountName: "台北富邦信用卡",
          accountType: "credit",
          currency: "TWD",
          autopayAccount,
        },
        now,
      );
    const cardId = card().recordKey;
    const depositId = deposit("bank:fubon:4321:aaaa:TWD").recordKey;
    const payment = async () => {
      const row = (await getBankAccounts(db)).find(
        (item) => item.id === cardId,
      );
      return {
        id: row?.paymentAccountId,
        source: row?.paymentAccountSource,
        bank: row?.bankAutopay?.status,
      };
    };

    await persistStagedSyncWrite(db, {
      records: [
        deposit("bank:fubon:4321:aaaa:TWD"),
        card({ bankCode: "012", last4: "4321" }),
      ],
    });
    expect(await payment()).toEqual({
      id: depositId,
      source: "bank",
      bank: "enabled",
    });

    // 繳款頁未取得（undefined）時保留上次的扣款帳戶。
    await persistStagedSyncWrite(db, { records: [card(undefined)] });
    expect(await payment()).toEqual({
      id: depositId,
      source: "bank",
      bank: "enabled",
    });

    // 手動「不指定」優先於銀行資料；移除手動設定後恢復銀行資料。
    await setPaymentAccount(db, cardId, null);
    expect(await payment()).toEqual({
      id: null,
      source: "manual",
      bank: "enabled",
    });
    await clearPaymentAccount(db, cardId);
    expect((await payment()).source).toBe("bank");

    // 扣款帳戶只能是同幣別存款；對象只能是信用卡或貸款。
    await expect(setPaymentAccount(db, cardId, cardId)).rejects.toBeInstanceOf(
      InvalidPaymentAccountError,
    );
    await expect(setPaymentAccount(db, depositId, null)).rejects.toBeInstanceOf(
      BankAccountNotFoundError,
    );

    // 同銀行代碼與末四碼對到兩個帳戶時不自動帶入。
    await persistStagedSyncWrite(db, {
      records: [deposit("bank:fubon:4321:bbbb:TWD")],
    });
    expect(await payment()).toEqual({
      id: null,
      source: null,
      bank: "enabled",
    });

    // 銀行明確顯示未設定自動扣繳時覆寫舊資料。
    await persistStagedSyncWrite(db, { records: [card(null)] });
    expect(await payment()).toEqual({ id: null, source: null, bank: "none" });
  });

  it("銀行未提供扣款帳戶時，以同銀行唯一的同幣別存款推測；不唯一或銀行明確未設定時不推測", async () => {
    const deposit = (sourceId: string, currency = "TWD") =>
      bankAccountRecord(
        "sinopac",
        {
          sourceId,
          institutionName: "永豐銀行",
          accountType: "savings",
          currency,
        },
        now,
      );
    const card = (autopayAccount?: AutopayAccountHint | null) =>
      bankAccountRecord(
        "sinopac",
        {
          sourceId: "credit:sinopac:TWD",
          institutionName: "永豐銀行",
          accountName: "永豐信用卡",
          accountType: "credit",
          currency: "TWD",
          autopayAccount,
        },
        now,
      );
    const cardId = card().recordKey;
    const twd = deposit("bank:sinopac:2368:TWD");
    const payment = async () => {
      const row = (await getBankAccounts(db)).find(
        (item) => item.id === cardId,
      );
      return [row?.paymentAccountId, row?.paymentAccountSource];
    };

    // 外幣帳戶不列入：同幣別唯一即推測。
    const usd = deposit("bank:sinopac:2366:USD", "USD");
    await persistStagedSyncWrite(db, {
      records: [twd, usd, card()],
    });
    expect(await payment()).toEqual([twd.recordKey, "inferred"]);

    // 外幣卡推測仍只用同幣別帳戶，但可手動指定台幣帳戶扣款；外幣帳戶不能扣台幣款項。
    const usdCard = bankAccountRecord(
      "sinopac",
      {
        sourceId: "credit:sinopac:USD",
        institutionName: "永豐銀行",
        accountName: "永豐信用卡（USD）",
        accountType: "credit",
        currency: "USD",
      },
      now,
    );
    const usdPayment = async () => {
      const row = (await getBankAccounts(db)).find(
        (item) => item.id === usdCard.recordKey,
      );
      return [row?.paymentAccountId, row?.paymentAccountSource];
    };
    await persistStagedSyncWrite(db, { records: [usdCard] });
    expect(await usdPayment()).toEqual([usd.recordKey, "inferred"]);
    await setPaymentAccount(db, usdCard.recordKey, twd.recordKey);
    expect(await usdPayment()).toEqual([twd.recordKey, "manual"]);
    await expect(
      setPaymentAccount(db, cardId, usd.recordKey),
    ).rejects.toBeInstanceOf(InvalidPaymentAccountError);

    // 同銀行有兩個台幣帳戶時無法判斷。
    await persistStagedSyncWrite(db, {
      records: [deposit("bank:sinopac:9999:TWD")],
    });
    expect(await payment()).toEqual([null, null]);

    // 銀行明確顯示未設定自動扣繳時不推測。
    await db
      .prepare("DELETE FROM bank_accounts WHERE source_id = ?")
      .bind("bank:sinopac:9999:TWD")
      .run();
    await persistStagedSyncWrite(db, { records: [card(null)] });
    expect(await payment()).toEqual([null, null]);
  });

  it("存款名稱：保留連接器組好的「名稱 末四碼」，泛稱改顯示末碼", async () => {
    // 合成帳號；國泰 sourceId 含完整帳號，顯示層的末碼為末五碼。
    const deposit = (
      connectorId: "cathaybk" | "megabank" | "tdcc",
      sourceId: string,
      accountName: string,
    ) =>
      bankAccountRecord(
        connectorId,
        { sourceId, accountName, accountType: "savings", currency: "TWD" },
        now,
      );
    await persistStagedSyncWrite(db, {
      records: [
        deposit(
          "cathaybk",
          "bank:cathaybk:100000012345",
          depositAccountName("子帳戶", "100000012345", "國泰臺幣帳戶"),
        ),
        deposit("cathaybk", "bank:cathaybk:100000067890", "國泰臺幣帳戶"),
        deposit(
          "megabank",
          "bank:megabank:4321:aaaa:TWD",
          "兆豐存款末四碼 4321",
        ),
        // 舊版同步寫入的集保名稱，重新同步前也顯示末四碼。
        deposit("tdcc", "settlement:008:000000054321:TWD", "末五碼 54321"),
      ],
    });
    const names = Object.fromEntries(
      (await getBankAccounts(db)).map((row) => [row.sourceId, row.accountName]),
    );
    expect(names).toEqual({
      "bank:cathaybk:100000012345": "子帳戶 末四碼 2345",
      "bank:cathaybk:100000067890": "末五碼 67890",
      "bank:megabank:4321:aaaa:TWD": "末四碼 4321",
      "settlement:008:000000054321:TWD": "末四碼 4321",
    });
  });

  it("卡片欄位在重新同步時補上，bank API 只將卡片併入帳戶名稱", async () => {
    const accountId = "credit:ctbc:TWD";
    const account = bankAccountRecord(
      "ctbc",
      {
        sourceId: accountId,
        institutionName: "中國信託商業銀行",
        accountName: "中國信託信用卡",
        accountType: "credit",
        currency: "TWD",
      },
      now,
    );
    const transaction = (
      sourceId: string,
      card: { cardLast4?: string; cardName?: string; postedDate?: string } = {},
    ) =>
      bankTransactionRecord(
        "ctbc",
        {
          accountId,
          sourceId,
          postedDate: "2026-09-03",
          amount: -100,
          currency: "TWD",
          description: sourceId,
          status: "posted",
          ...card,
        },
        now,
      );

    await persistStagedSyncWrite(db, {
      records: [account, transaction("named"), transaction("suffix-only")],
    });
    await persistStagedSyncWrite(db, {
      records: [
        account,
        transaction("named", { cardLast4: "1111", cardName: "合成甲卡" }),
        transaction("suffix-only", { cardLast4: "3333" }),
      ],
    });

    const page = await getBankPage(db, 20);
    expect(
      page.transactions.map(({ description, accountName }) => ({
        description,
        accountName,
      })),
    ).toEqual(
      expect.arrayContaining([
        { description: "named", accountName: "合成甲卡 · 1111" },
        { description: "suffix-only", accountName: "中國信託信用卡 · 3333" },
      ]),
    );
    for (const row of page.transactions) {
      expect(row).not.toHaveProperty("cardLast4");
      expect(row).not.toHaveProperty("cardName");
    }
  });

  it("bank API 帶月份區間分頁時只回該月交易，且各頁不重複、不遺漏", async () => {
    const accountId = "credit:ctbc:TWD";
    const account = bankAccountRecord(
      "ctbc",
      {
        sourceId: accountId,
        institutionName: "中國信託商業銀行",
        accountName: "中國信託信用卡",
        accountType: "credit",
        currency: "TWD",
      },
      now,
    );
    const transaction = (sourceId: string, postedDate: string) =>
      bankTransactionRecord(
        "ctbc",
        {
          accountId,
          sourceId,
          postedDate,
          amount: -100,
          currency: "TWD",
          description: sourceId,
          status: "posted",
        },
        now,
      );
    await persistStagedSyncWrite(db, {
      records: [
        account,
        transaction("oct-1", "2026-10-01"),
        transaction("sep-30", "2026-09-30"),
        transaction("sep-15", "2026-09-15"),
        transaction("sep-01", "2026-09-01"),
        transaction("aug-31", "2026-08-31"),
      ],
    });
    const range = { from: "2026-09-01", to: "2026-10-01" };

    const first = await getBankPage(db, 2, undefined, range);
    expect(first.transactions.map((row) => row.description)).toEqual([
      "sep-30",
      "sep-15",
    ]);
    expect(first.hasMore).toBe(true);

    const second = await getBankPage(
      db,
      2,
      {
        effectiveDate: first.last!.effectiveDate,
        updatedAt: first.last!.updatedAt,
        id: first.last!.id,
      },
      range,
    );
    expect(second.transactions.map((row) => row.description)).toEqual([
      "sep-01",
    ]);
    expect(second.hasMore).toBe(false);
  });

  it("貸款資料缺值時保留既有非空類別、利率、開戶日與繳款欄位", async () => {
    const sourceId = "loan:sinopac:stable-test-id";
    const write = async (includeFields: boolean) => {
      await persistStagedSyncWrite(db, {
        records: [
          bankAccountRecord(
            "sinopac",
            {
              sourceId,
              institutionName: "永豐銀行",
              accountType: "loan",
              currency: includeFields ? "TWD" : "",
              ...(includeFields
                ? {
                    accountName: "信用貸款",
                    loanCategory: "personal" as const,
                    loanInterestRate: 2.07,
                    openedDate: "2024-04-05",
                  }
                : {}),
            },
            now,
          ),
          ...(includeFields
            ? [
                bankBalanceSnapshotRecord(
                  "sinopac",
                  {
                    accountId: sourceId,
                    sourceId: "loan:current",
                    balance: -493_828,
                    currency: "TWD",
                    asOfAt: now,
                    paymentDueDate: "2026-10-12",
                    loanPaymentAmount: 840,
                  },
                  now,
                ),
              ]
            : []),
        ],
      });
    };

    await write(true);
    await write(false);

    const page = await getBankPage(db, 20);
    expect(page.accounts).toEqual([
      expect.objectContaining({
        connectorId: "sinopac",
        currency: "TWD",
        accountName: "信用貸款",
        loanCategory: "personal",
        loanInterestRate: 2.07,
        openedDate: "2024-04-05",
        paymentDueDate: "2026-10-12",
        loanPaymentAmount: 840,
      }),
    ]);
  });

  it("新貸款快照未解析總應繳金額時保留舊 loanPaymentAmount", async () => {
    const sourceId = "loan:sinopac:payment-total-test";
    const accountRecord = bankAccountRecord(
      "sinopac",
      {
        sourceId,
        institutionName: "永豐銀行",
        accountType: "loan",
        loanCategory: "personal",
        currency: "TWD",
      },
      now,
    );
    const snapshotRecord = (
      balance: number,
      paymentDueDate: string,
      loanPaymentAmount?: number,
    ) =>
      bankBalanceSnapshotRecord(
        "sinopac",
        {
          accountId: sourceId,
          sourceId: "loan:current",
          balance,
          currency: "TWD",
          paymentDueDate,
          asOfAt: now,
          ...(loanPaymentAmount != null ? { loanPaymentAmount } : {}),
        },
        now,
      );

    await persistStagedSyncWrite(db, {
      records: [accountRecord, snapshotRecord(-100_000, "2026-10-12", 840)],
    });
    await persistStagedSyncWrite(db, {
      records: [accountRecord, snapshotRecord(-90_000, "2026-11-12")],
    });

    const page = await getBankPage(db, 20);
    expect(page.accounts).toEqual([
      expect.objectContaining({
        balance: -90_000,
        paymentDueDate: "2026-11-12",
        loanPaymentAmount: 840,
      }),
    ]);
  });

  it("完整貸款總覽停用已消失帳戶但保留快照，空結果可停用全部且再出現時復活", async () => {
    const sourceA = "loan:cathaybk:0000000000000001";
    const sourceB = "loan:cathaybk:0000000000000002";
    const loanAccount = (sourceId: string) =>
      bankAccountRecord(
        "cathaybk",
        {
          sourceId,
          institutionName: "國泰世華銀行",
          accountName: "房屋貸款",
          accountType: "loan",
          loanCategory: "housing",
          loanInterestRate: 2.1,
          currency: "TWD",
        },
        now,
      );
    const snapshot = (
      sourceId: string,
      sourceKey: string,
      balance: number,
      at: string,
    ) =>
      bankBalanceSnapshotRecord(
        "cathaybk",
        {
          accountId: sourceId,
          sourceId: sourceKey,
          balance,
          currency: "TWD",
          asOfAt: at,
        },
        now,
      );
    await persistStagedSyncWrite(db, {
      records: [
        loanAccount(sourceA),
        snapshot(sourceA, "first-overview", -100_000, now),
        loanAccount(sourceB),
        snapshot(sourceB, "first-overview", -200_000, now),
      ],
    });

    await persistStagedSyncWrite(db, {
      records: [
        loanAccount(sourceB),
        snapshot(
          sourceB,
          "second-overview",
          -180_000,
          "2026-09-02T10:30:00+08:00",
        ),
      ],
      afterPromoteStatements: [
        deactivateMissingCathayLoanAccountsStatement(db, [sourceB], now),
      ],
    });
    expect((await getBankPage(db, 20)).accounts).toEqual([
      expect.objectContaining({ sourceId: sourceB, accountType: "loan" }),
    ]);
    expect(
      await db
        .prepare("SELECT inactive_at FROM bank_accounts WHERE source_id = ?")
        .bind(sourceA)
        .first("inactive_at"),
    ).toBe(now);
    expect(
      await db
        .prepare(
          "SELECT COUNT(*) AS n FROM bank_balance_snapshots WHERE account_id = ?",
        )
        .bind(loanAccount(sourceA).recordKey)
        .first("n"),
    ).toBe(1);

    const emptyAt = "2026-09-03T10:30:00+08:00";
    await persistStagedSyncWrite(db, {
      records: [],
      afterPromoteStatements: [
        deactivateMissingCathayLoanAccountsStatement(db, [], emptyAt),
      ],
    });
    expect((await getBankPage(db, 20)).accounts).toEqual([]);
    expect(
      await db
        .prepare("SELECT COUNT(*) AS n FROM bank_balance_snapshots")
        .first("n"),
    ).toBe(3);

    await persistStagedSyncWrite(db, {
      records: [
        loanAccount(sourceB),
        snapshot(
          sourceB,
          "recovered-overview",
          -170_000,
          "2026-09-04T10:30:00+08:00",
        ),
      ],
      afterPromoteStatements: [
        deactivateMissingCathayLoanAccountsStatement(
          db,
          [sourceB],
          "2026-09-04T10:30:00+08:00",
        ),
      ],
    });
    expect((await getBankPage(db, 20)).accounts).toEqual([
      expect.objectContaining({ sourceId: sourceB, accountType: "loan" }),
    ]);
  });

  it.each([
    ["店名縮寫", "DEMO SHOP", "DEMO SHOP TAIPEI", "DEMO SHOP TAIPEI"],
    [
      "公司名與分店名",
      "商業服務",
      "測試便利商店股份有限公司",
      "測試便利商店－示範分店A0000 TAIPEI",
    ],
    ["店名不明", "", "", "DEMO SHOP TAIPEI"],
  ])(
    "台新%s修復已保存的重複，授權消失及出帳後仍保留時間、分類、排除及發票關係",
    async (
      _scenario,
      identityDescription,
      pendingDescription,
      postedDescription,
    ) => {
      await taishinSettings();
      const authorization = structuredClone(realtime);
      authorization.value.fmtRealTxListMap[0].txlist[0][2] =
        identityDescription;
      authorization.value.fmtRealTxListMap[0].txlist[0][6] = pendingDescription;
      const unposted = structuredClone(unbilled);
      unposted.value.unpostedTx["001TWD"].data[0].txlist[0][2] =
        postedDescription;
      const statement = structuredClone(taishinBill);
      statement.value.newAcctDetailList[0].detail[0].showOutDesc =
        postedDescription;
      const pending = parseTaishinCreditCardData(
        { ...taishinBase, realtime: authorization },
        bankNow,
      );
      await writeTaishin(pending);
      const pendingId = taishinRecords(pending).find(
        (row) => row.entityType === "bank_transaction",
      )!.recordKey;
      await db.batch([
        db
          .prepare(
            "INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, created_at, updated_at) VALUES (?, 1, 'created', 'updated')",
          )
          .bind(pendingId),
        db
          .prepare(
            "INSERT INTO classification_overrides VALUES ('taishin-category', 'bank_transaction', ?, 'shopping', 'created', 'updated')",
          )
          .bind(pendingId),
        db.prepare(
          "INSERT INTO invoices (id, connector_id, source_id, invoice_date, amount, created_at, updated_at) VALUES ('invoice', 'einvoice', 'invoice', '2026-10-05', 252, 't', 't')",
        ),
        db
          .prepare(
            "INSERT INTO invoice_transaction_preferences VALUES ('invoice', ?, 'linked', 'created', 'updated')",
          )
          .bind(pendingId),
      ]);
      const posted = parseTaishinCreditCardData(
        { ...taishinBase, unbilled: unposted },
        bankNow,
      );
      await persistStagedSyncWrite(db, { records: taishinRecords(posted) });
      expect(await listBankTransactions(db, 20)).toHaveLength(2);
      expect((await writeTaishin(posted)).bankTransactions).toBe(0);
      const postedId = taishinRecords(posted).find(
        (row) => row.entityType === "bank_transaction",
      )!.recordKey;
      for (const data of [
        posted,
        parseTaishinCreditCardData(
          { ...taishinBase, bills: [statement] },
          bankNow,
        ),
        pending,
      ])
        expect((await writeTaishin(data)).bankTransactions).toBe(0);
      const visible = await listBankTransactions(db, 20);
      expect(visible).toHaveLength(1);
      expect(visible[0]).toMatchObject({
        id: postedId,
        amount: -252,
        description: postedDescription,
        currency: "TWD",
        status: "posted",
        authorizedAt: "2026-10-05T09:15:30+08:00",
        postedDate: "2026-10-06",
        calculationPreference: 1,
      });
      expect(
        await db
          .prepare(
            "SELECT matched_transaction_id FROM bank_transactions WHERE id = ?",
          )
          .bind(pendingId)
          .first("matched_transaction_id"),
      ).toBe(postedId);
      expect(
        await db
          .prepare(
            "SELECT category_id FROM classification_overrides WHERE target_id = ?",
          )
          .bind(postedId)
          .first("category_id"),
      ).toBe("shopping");
      expect(
        await db
          .prepare(
            "SELECT transaction_id FROM invoice_transaction_preferences WHERE invoice_id = 'invoice'",
          )
          .first("transaction_id"),
      ).toBe(postedId);
      expect(
        await db
          .prepare("SELECT COUNT(*) AS n FROM bank_transactions")
          .first("n"),
      ).toBe(2);
      expect(
        (await db.prepare("PRAGMA foreign_key_check").all()).results,
      ).toEqual([]);
    },
  );

  it.each([
    ["taishin", 3, 2],
    ["taishin", 2, 3],
    ["esun", 3, 2],
    ["esun", 2, 3],
    ["sinopac", 3, 2],
    ["sinopac", 2, 3],
    ["firstbank", 3, 2],
    ["firstbank", 2, 3],
    ["hncb", 3, 2],
    ["hncb", 2, 3],
    ["megabank", 3, 2],
    ["megabank", 2, 3],
  ] as const)(
    "%s 同日同額 %i 筆授權／%i 筆明細逐一配對，補齊及重送不改既有關係",
    async (connectorId, authorizationCount, detailCount) => {
      await db
        .prepare(
          "INSERT INTO connector_settings (id, connector_id, encrypted_config, created_at, updated_at) VALUES (?, ?, 'config', 't', 't') ON CONFLICT(connector_id) DO UPDATE SET encrypted_config = 'config'",
        )
        .bind(connectorId, connectorId)
        .run();
      const accountSourceId =
        connectorId === "taishin" ||
        connectorId === "sinopac" ||
        connectorId === "esun"
          ? `credit:${connectorId}:main`
          : `credit:${connectorId}:1234`;
      const cardAccount = bankAccountRecord(
        connectorId,
        {
          sourceId: accountSourceId,
          accountType: "credit",
          currency: "TWD",
        },
        now,
      );
      const records = (feed: "realtime" | "history") =>
        [1, 2, 3].map((index) =>
          bankTransactionRecord(
            connectorId,
            {
              accountId: accountSourceId,
              sourceId:
                connectorId === "taishin"
                  ? `taishin:card:tx:v2:TWD:2026-10-05:-252:1234:${feed}${index}:1`
                  : connectorId === "esun"
                    ? `2026-10-05T00:00:00.000Z:credit:esun:1234:${feed}${index}:252:TWD:1`
                    : connectorId === "sinopac"
                      ? `sinopac:card:tx:v2:TWD:2026-10-05:-252:1234:${feed === "realtime" ? index : index + 10}`
                      : `${connectorId}:card:tx:${feed}${index}`,
              authorizedAt:
                feed === "realtime"
                  ? `2026-10-05T09:15:0${index}+08:00`
                  : "2026-10-05",
              postedDate:
                feed === "history" && connectorId !== "esun"
                  ? "2026-10-06"
                  : undefined,
              amount: -252,
              currency: "TWD",
              description: `${feed}${index}`,
              status:
                feed === "realtime" || connectorId === "esun"
                  ? "pending"
                  : "posted",
              ...(connectorId === "esun" ? { cardLast4: "1234" } : {}),
              raw: { cardLast4: "1234", esunFeed: feed },
            },
            now,
          ),
        );
      const authorizations = records("realtime");
      const details = records("history");
      const write = async (records: SyncWriteRecord[]) => {
        const prepared =
          connectorId === "taishin"
            ? await prepareTaishinAuthorizationWrite(db, records, "config")
            : connectorId === "esun"
              ? await prepareEsunAuthorizationWrite(db, records)
              : connectorId === "sinopac"
                ? await prepareSinopacAuthorizationWrite(db, records, [])
                : await prepareCardAuthorizationWrite(
                    db,
                    connectorId,
                    records,
                    {
                      sourcePattern: `${connectorId}:card:tx:%`,
                      cardId: (row) =>
                        (JSON.parse(row.raw_payload) as { cardLast4?: string })
                          .cardLast4,
                      encryptedConfig: "config",
                    },
                  );
        return persistStagedSyncWrite(db, {
          ...prepared,
          settingsGuard: { connectorId, encryptedConfig: "config" },
        });
      };
      const links = async () =>
        (
          await db
            .prepare(
              "SELECT id, matched_transaction_id FROM bank_transactions WHERE connector_id = ? AND matched_transaction_id IS NOT NULL ORDER BY source_id",
            )
            .bind(connectorId)
            .all<{ id: string; matched_transaction_id: string }>()
        ).results;
      await write([
        cardAccount,
        ...authorizations.slice(0, authorizationCount).reverse(),
      ]);
      await db.batch([
        db
          .prepare(
            "INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, created_at, updated_at) VALUES (?, 1, 't', 't')",
          )
          .bind(authorizations[0].recordKey),
        db
          .prepare(
            "INSERT INTO classification_overrides VALUES ('group-category', 'bank_transaction', ?, 'food', 't', 't')",
          )
          .bind(authorizations[0].recordKey),
        db.prepare(
          "INSERT INTO invoices (id, connector_id, source_id, invoice_date, amount, created_at, updated_at) VALUES ('group-invoice', 'einvoice', 'group-invoice', '2026-10-05', 252, 't', 't')",
        ),
        db
          .prepare(
            "INSERT INTO invoice_transaction_preferences VALUES ('group-invoice', ?, 'linked', 't', 't')",
          )
          .bind(authorizations[0].recordKey),
      ]);
      await write(details.slice(0, detailCount).reverse());
      const initialLinks = await links();
      expect(initialLinks).toEqual(
        authorizations
          .slice(0, Math.min(authorizationCount, detailCount))
          .map((record, index) => ({
            id: record.recordKey,
            matched_transaction_id: details[index].recordKey,
          })),
      );
      expect(await listBankTransactions(db, 20)).toHaveLength(3);
      expect(
        (await write(details.slice(0, detailCount))).bankTransactions,
      ).toBe(0);
      expect(await links()).toEqual(initialLinks);
      const remaining =
        authorizationCount > detailCount
          ? details.slice(detailCount)
          : authorizations.slice(authorizationCount);
      expect((await write(remaining)).bankTransactions).toBe(1);
      for (const records of [details, [...authorizations].reverse()]) {
        expect((await write(records)).bankTransactions).toBe(0);
      }
      expect(await links()).toEqual(
        authorizations.map((record, index) => ({
          id: record.recordKey,
          matched_transaction_id: details[index].recordKey,
        })),
      );
      const visible = await listBankTransactions(db, 20);
      expect(visible).toHaveLength(3);
      expect(visible.reduce((total, row) => total + row.amount, 0)).toBe(-756);
      expect(
        visible.find((row) => row.id === details[0].recordKey),
      ).toMatchObject({
        authorizedAt: "2026-10-05T09:15:01+08:00",
        calculationPreference: 1,
      });
      expect(
        await db
          .prepare(
            "SELECT category_id FROM classification_overrides WHERE target_id = ?",
          )
          .bind(details[0].recordKey)
          .first("category_id"),
      ).toBe("food");
      expect(
        await db
          .prepare(
            "SELECT transaction_id FROM invoice_transaction_preferences WHERE invoice_id = 'group-invoice'",
          )
          .first("transaction_id"),
      ).toBe(details[0].recordKey);
      expect(
        (await db.prepare("PRAGMA foreign_key_check").all()).results,
      ).toEqual([]);
    },
  );

  it.each(["taishin", "esun", "sinopac", "ctbc", "ubot"] as const)(
    "%s 預授權數日後才請款或明細早一天時跨日配對並保留明細日期，多筆可能或明細早兩天時不配對",
    async (connectorId) => {
      const accountSourceId = `credit:${connectorId}:main`;
      const cardAccount = bankAccountRecord(
        connectorId,
        { sourceId: accountSourceId, accountType: "credit", currency: "TWD" },
        now,
      );
      let sequence = 0;
      const make = (
        feed: "realtime" | "history",
        key: string,
        day: string,
        amount: number,
        status: "pending" | "posted" = feed === "realtime" ||
        connectorId === "esun"
          ? "pending"
          : "posted",
      ) =>
        bankTransactionRecord(
          connectorId,
          {
            accountId: accountSourceId,
            sourceId:
              connectorId === "taishin"
                ? `taishin:card:tx:v2:TWD:${day}:${amount}:1234:${key}:1`
                : connectorId === "esun"
                  ? `${day}T00:00:00.000Z:credit:esun:1234:${key}:${-amount}:TWD:1`
                  : connectorId === "sinopac"
                    ? `sinopac:card:tx:v2:TWD:${day}:${amount}:1234:${++sequence}`
                    : `${connectorId}:card:tx:${key}:1`,
            authorizedAt: feed === "realtime" ? `${day}T13:07:00+08:00` : day,
            postedDate:
              status === "posted" && connectorId !== "esun" ? day : undefined,
            amount,
            currency: "TWD",
            description: key,
            status,
            ...(connectorId === "esun" ? { cardLast4: "1234" } : {}),
            raw: { cardLast4: "1234", esunFeed: feed },
          },
          now,
        );
      // a 預授權後三天請款；b 兩筆授權都可能對應同一筆明細；c 的明細早兩天；
      // d 的明細依海外特店時區早一天。
      const authorizations = [
        make("realtime", "a", "2026-10-07", -21290),
        make("realtime", "b1", "2026-10-07", -60),
        make("realtime", "b2", "2026-10-08", -60),
        make("realtime", "c", "2026-10-12", -500),
        make("realtime", "d", "2026-10-15", -777),
      ];
      const details = [
        make("history", "a-detail", "2026-10-10", -21290),
        make("history", "b-detail", "2026-10-09", -60),
        make("history", "c-detail", "2026-10-10", -500),
        make("history", "d-detail", "2026-10-14", -777),
      ];
      const write = async (records: SyncWriteRecord[]) =>
        persistStagedSyncWrite(
          db,
          connectorId === "taishin"
            ? await prepareTaishinAuthorizationWrite(db, records)
            : connectorId === "esun"
              ? await prepareEsunAuthorizationWrite(db, records)
              : connectorId === "sinopac"
                ? await prepareSinopacAuthorizationWrite(db, records, [])
                : connectorId === "ctbc"
                  ? await prepareCtbcAuthorizationWrite(db, records)
                  : await prepareCardAuthorizationWrite(
                      db,
                      connectorId,
                      records,
                      {
                        sourcePattern: `${connectorId}:card:tx:%`,
                        cardId: (row) =>
                          (
                            JSON.parse(row.raw_payload) as {
                              cardLast4?: string;
                            }
                          ).cardLast4,
                      },
                    ),
        );
      const expectVisible = async () => {
        const visible = await listBankTransactions(db, 20);
        expect(visible).toHaveLength(7);
        expect(visible.reduce((total, row) => total + row.amount, 0)).toBe(
          -23247,
        );
        expect(visible.filter((row) => row.amount === -21290)).toMatchObject([
          { authorizedAt: "2026-10-10" },
        ]);
        expect(visible.filter((row) => row.amount === -777)).toMatchObject([
          { authorizedAt: "2026-10-14" },
        ]);
      };
      await write([cardAccount, ...authorizations]);
      await write(details);
      await expectVisible();
      expect(
        (await write([...details, ...authorizations])).bankTransactions,
      ).toBe(0);
      await expectVisible();
      if (connectorId === "esun") {
        // 入帳時名稱改變而換了識別，仍沿同日規則接到入帳，不再多出一筆。
        await write([
          make("history", "a-posted", "2026-10-10", -21290, "posted"),
        ]);
        await expectVisible();
      }
      if (connectorId === "taishin" || connectorId === "ubot") {
        // 授權之後以原識別入帳時，沿既有跨日連結更新明細，日期不退回授權日。
        await write([make("realtime", "a", "2026-10-07", -21290, "posted")]);
        await expectVisible();
      }
      expect(
        (await db.prepare("PRAGMA foreign_key_check").all()).results,
      ).toEqual([]);
    },
  );

  it.each(["firstbank", "hncb", "megabank"] as const)(
    "%s 未出帳明細即為已入帳，結帳合併與重抓不遺失、不重複，並移轉使用者設定",
    async (connectorId) => {
      const date = new Date("2026-10-08T00:00:00Z");
      const parse = (stage: "unbilled" | "billed", includeUnbilled = false) => {
        const tx = {
          CardNo: "99991234",
          TransDate: "2026/10/05",
          AcctAmount: "252",
          TransDetail: "合成商店",
        };
        if (connectorId === "firstbank")
          return parseFirstbankData(
            stage === "unbilled"
              ? {
                  cardUnbilled: {
                    HEAD: { MSGID: "CMSQRY0008", RETURNCODE: "0000" },
                    CONTENT: { Records: [tx, tx] },
                  },
                }
              : {
                  cardBill: {
                    HEAD: { MSGID: "CMSQRY0014", RETURNCODE: "0000" },
                    CONTENT: {
                      BillRecords: [
                        {
                          CardNo: "99991234",
                          BillingPeriod: "2026-10",
                          BillDate: "2026/10/07",
                          TotalAmount: "504",
                          Records: [
                            { ...tx, AcctDate: "2026/10/06" },
                            { ...tx, AcctDate: "2026/10/06" },
                          ],
                        },
                      ],
                    },
                  },
                },
            date,
          );
        if (connectorId === "hncb") {
          const detail = {
            txDateMM: "10",
            txDateDD: "05",
            valueDate: "10/06",
            txMemo: "合成商店",
            txAmount: "252",
            cardNoMask: "****1234",
          };
          const details = [detail, detail];
          return parseHncbApiData(
            stage === "unbilled"
              ? { unbilled: { details } }
              : { bills: [{ billYear: 2026, billMonth: 10, details }] },
            date,
          );
        }
        const row = {
          cardNo: "99991234",
          purchaseDate: "2026-10-05",
          postDate: "2026-10-06",
          merchantChiName: "合成商店",
          sourceAmt: "252",
          sourceCurr: "TWD",
        };
        const unbilled = { ...row, acctMon: "999912" };
        const billed = { ...row, acctMon: "202610" };
        return parseMegabankData(
          {
            deposits: {},
            depositTransactions: [],
            cardOverview: {},
            cardBills: {},
            cardHome: {},
            cardTransactions: {
              rsData: {
                detailList:
                  stage === "unbilled"
                    ? [unbilled, unbilled]
                    : includeUnbilled
                      ? [unbilled, unbilled, billed, billed]
                      : [billed, billed],
              },
            },
          },
          date,
        );
      };
      const write = async (data: ReturnType<typeof parse>) => {
        const records = [
          ...data.bankAccounts.map((row) =>
            bankAccountRecord(connectorId, row, now),
          ),
          ...data.bankTransactions.map((row) =>
            bankTransactionRecord(connectorId, row, now),
          ),
        ];
        const prepared = await prepareUnbilledCardWrite(
          db,
          connectorId,
          records,
          {
            sourcePattern: `${connectorId}:card:tx:%`,
            cardId: (row) =>
              connectorId === "hncb"
                ? (row.card_last4 ?? "main")
                : connectorId === "firstbank"
                  ? firstbankCardId(row)
                  : (JSON.parse(row.raw_payload) as { cardLast4: string })
                      .cardLast4,
          },
        );
        await persistStagedSyncWrite(db, prepared);
      };
      const initial = parse("unbilled");
      expect(initial.bankTransactions).toHaveLength(2);
      expect(
        initial.bankTransactions.every((tx) => tx.status === "posted"),
      ).toBe(true);
      await write(initial);
      const unbilledVisible = await listBankTransactions(db, 20);
      expect(unbilledVisible).toHaveLength(2);
      const firstUnbilledId = unbilledVisible[0]!.id;
      await db.batch([
        db
          .prepare(
            `INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, note, created_at, updated_at)
             VALUES (?, 1, '未出帳備註', ?, ?)`,
          )
          .bind(firstUnbilledId, now, now),
        db
          .prepare(
            `INSERT INTO classification_overrides (id, target_type, target_id, category_id, created_at, updated_at)
             VALUES (?, 'bank_transaction', ?, 'food', ?, ?)`,
          )
          .bind(
            `override:bank_transaction:${firstUnbilledId}`,
            firstUnbilledId,
            now,
            now,
          ),
      ]);

      await write(parse("billed", true));
      const ids = (await listBankTransactions(db, 20))
        .map((row) => row.id)
        .sort();
      expect(ids).toHaveLength(2);
      for (const data of [parse("billed"), parse("unbilled"), parse("billed")])
        await write(data);
      const visible = await listBankTransactions(db, 20);
      expect(visible.map((row) => row.id).sort()).toEqual(ids);
      expect(visible.every((row) => row.status === "posted")).toBe(true);
      expect(visible.reduce((total, row) => total + row.amount, 0)).toBe(-504);
      // 確認未出帳階段的使用者分類、排除計算與備註在合併成帳單後仍保留在其中一筆可見列上。
      const prefs = (
        await db
          .prepare(
            "SELECT transaction_id, excluded_from_calculation, note FROM bank_transaction_preferences",
          )
          .all<{
            transaction_id: string;
            excluded_from_calculation: number;
            note: string;
          }>()
      ).results;
      expect(prefs).toHaveLength(1);
      expect(ids).toContain(prefs[0]!.transaction_id);
      expect(prefs[0]).toMatchObject({
        excluded_from_calculation: 1,
        note: "未出帳備註",
      });
      const overrides = (
        await db
          .prepare(
            "SELECT target_id, category_id FROM classification_overrides",
          )
          .all<{ target_id: string; category_id: string }>()
      ).results;
      expect(overrides).toHaveLength(1);
      expect(ids).toContain(overrides[0]!.target_id);
      expect(overrides[0]?.category_id).toBe("food");
      expect(
        (await db.prepare("PRAGMA foreign_key_check").all()).results,
      ).toEqual([]);
    },
  );

  it("第一銀行多個卡號帳戶合併時合計帳單與負債，且同額繳款不共用既有交易", async () => {
    const cards = ["credit:firstbank:1234", "credit:firstbank:5678"];
    const main = "credit:firstbank:main";
    const earlier = "2026-08-10T00:00:00Z";
    const latest = "2026-08-11T00:00:00Z";
    const payment = (accountId: string, hash: string) =>
      bankTransactionRecord(
        "firstbank",
        {
          accountId,
          sourceId: `firstbank:card:payment:${hash.repeat(16)}`,
          postedDate: "2026-08-18",
          amount: 100,
          currency: "TWD",
          description: "第一銀行信用卡繳款",
        },
        now,
      );
    const bill = (
      accountId: string,
      billingPeriod: string,
      statementAmount: number,
      isPaid: boolean,
    ) =>
      creditCardBillRecord(
        "firstbank",
        {
          accountId,
          sourceId: `bill:${accountId}:${billingPeriod}`,
          billingPeriod,
          statementAmount,
          paidAmount: isPaid ? statementAmount : undefined,
          isPaid,
          currency: "TWD",
        },
        now,
      );
    const snapshot = (accountId: string, balance: number, asOfAt: string) =>
      bankBalanceSnapshotRecord(
        "firstbank",
        {
          accountId,
          sourceId: `snapshot:${accountId}:${asOfAt}`,
          balance,
          currency: "TWD",
          asOfAt,
        },
        now,
      );
    await persistStagedSyncWrite(db, {
      records: [
        ...cards.map((sourceId) =>
          bankAccountRecord(
            "firstbank",
            { sourceId, accountType: "credit", currency: "TWD" },
            now,
          ),
        ),
        bill(cards[0]!, "2026-07", 700, true),
        bill(cards[1]!, "2026-07", 300, false),
        bill(cards[0]!, "2026-06", 50, true),
        bill(cards[1]!, "2026-06", 60, true),
        snapshot(cards[0]!, -600, earlier),
        snapshot(cards[1]!, -300, earlier),
        snapshot(cards[0]!, -700, latest),
        payment(cards[0]!, "a"),
      ],
    });
    const debt = async () =>
      (await calculateCurrentFinancialSnapshot(db)).creditCardDebtTwd;
    expect(await debt()).toBe(1000);

    await consolidateFirstbankCreditAccounts(db, now);

    // 尚未寫入新餘額時，負債仍是各卡合計。
    expect(await debt()).toBe(1000);
    expect(
      (
        await db
          .prepare(
            "SELECT DISTINCT as_of_at, balance FROM bank_balance_snapshots ORDER BY as_of_at",
          )
          .all()
      ).results,
    ).toEqual([
      { as_of_at: earlier, balance: -900 },
      { as_of_at: latest, balance: -1000 },
    ]);
    expect(
      (
        await db
          .prepare(
            "SELECT billing_period, statement_amount, paid_amount, is_paid FROM credit_card_bills ORDER BY billing_period",
          )
          .all()
      ).results,
    ).toEqual([
      {
        billing_period: "2026-06",
        statement_amount: 110,
        paid_amount: 110,
        is_paid: 1,
      },
      {
        billing_period: "2026-07",
        statement_amount: 1000,
        paid_amount: 700,
        is_paid: 0,
      },
    ]);

    // 識別相同的沿用既有列，另一張卡的同額繳款獨立保存。
    const [first, second] = await alignStoredFirstbankCardTransactionIds(db, [
      payment(main, "a"),
      payment(main, "b"),
    ]);
    expect(first!.recordKey).toBe(payment(cards[0]!, "a").recordKey);
    expect(second!.recordKey).toBe(payment(main, "b").recordKey);
    // 兩筆都無法以識別對應時不猜測。
    const ambiguous = [payment(main, "c"), payment(main, "d")];
    expect(await alignStoredFirstbankCardTransactionIds(db, ambiguous)).toEqual(
      ambiguous,
    );
  });

  it("第一銀行舊的卡號帳戶與無卡號帳戶併入共用帳戶，不留下過期溢繳並保留使用者設定", async () => {
    const response = (code: string, key: string, records: unknown[]) => ({
      HEAD: { MSGID: code, RETURNCODE: "0000" },
      CONTENT: { [key]: records },
    });
    // 本期帳單已繳清；近期繳款不帶卡號，並包含上期繳款。
    const current = parseFirstbankData(
      {
        cardBill: response("CMSQRY0014", "BillRecords", [
          {
            BillingPeriod: "2026-08",
            BillDate: "2026/08/03",
            PayEndDate: "2026/08/18",
            TotalAmount: "700",
            Records: [
              {
                CardNo: "99991234",
                TransDate: "2026/07/19",
                AcctDate: "2026/07/21",
                AcctAmount: "700",
                TransDetail: "合成電信",
              },
            ],
          },
        ]),
        recentPayments: response("CMSQRY0006", "Records", [
          { PayDate: "2026/08/18", Amount: "700" },
          { PayDate: "2026/06/18", Amount: "500" },
        ]),
        cardUnbilled: response("CMSQRY0008", "Records", []),
      },
      new Date("2026-08-20T00:00:00Z"),
    );
    const legacyCard = "credit:firstbank:1234";
    const main = "credit:firstbank:main";
    const purchase = current.bankTransactions.find((tx) => tx.amount < 0)!;
    const legacyPayment = {
      accountId: legacyCard,
      sourceId: `firstbank:card:payment:${"a".repeat(16)}`,
      postedDate: "2026-06-18",
      authorizedAt: "2026-06-18",
      amount: 500,
      currency: "TWD",
      description: "第一銀行信用卡繳款",
      raw: { cardLast4: "1234" },
    };
    const mainPayment = {
      ...legacyPayment,
      accountId: main,
      sourceId: `firstbank:card:payment:${"b".repeat(16)}`,
      raw: {},
    };
    const legacyPurchase = bankTransactionRecord(
      "firstbank",
      { ...purchase, accountId: legacyCard, cardLast4: undefined },
      now,
    );
    const mainPaymentRecord = bankTransactionRecord(
      "firstbank",
      mainPayment,
      now,
    );
    const snapshot = (accountId: string, balance: number, asOfAt: string) =>
      bankBalanceSnapshotRecord(
        "firstbank",
        {
          accountId,
          sourceId: `snapshot:${asOfAt}`,
          balance,
          currency: "TWD",
          asOfAt,
        },
        now,
      );
    const bill = (
      accountId: string,
      billingPeriod: string,
      extra: Partial<Parameters<typeof creditCardBillRecord>[1]> = {},
      updatedAt = now,
    ) =>
      creditCardBillRecord(
        "firstbank",
        {
          accountId,
          sourceId: `bill:${accountId}:${billingPeriod}`,
          billingPeriod,
          currency: "TWD",
          ...extra,
        },
        updatedAt,
      );
    await persistStagedSyncWrite(db, {
      records: [
        ...[legacyCard, main].map((sourceId) =>
          bankAccountRecord(
            "firstbank",
            { sourceId, accountType: "credit", currency: "TWD" },
            now,
          ),
        ),
        snapshot(main, 500, "2026-07-05T00:00:00Z"),
        snapshot(legacyCard, -700, "2026-08-10T00:00:00Z"),
        bill(main, "2026-07", { statementAmount: 0 }),
        bill(
          legacyCard,
          "2026-07",
          { isPaid: true, paymentDueDate: "2026-07-18" },
          "2026-08-01T00:00:00Z",
        ),
        bill(legacyCard, "2026-08", { statementAmount: 700 }),
        legacyPurchase,
        bankTransactionRecord("firstbank", legacyPayment, now),
        mainPaymentRecord,
      ],
    });
    await db.batch([
      db
        .prepare(
          `INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, note, created_at, updated_at)
           VALUES (?, NULL, '繳款備註', ?, ?), (?, 1, '消費備註', ?, ?)`,
        )
        .bind(
          mainPaymentRecord.recordKey,
          now,
          now,
          legacyPurchase.recordKey,
          now,
          now,
        ),
      db
        .prepare(
          `INSERT INTO recurring_expense_preferences (series_key, account_id, name)
           VALUES ('series', 'firstbank:credit:firstbank:1234', '電信費')`,
        )
        .bind(),
    ]);
    const recurringItem = (accountId: string) => ({
      key: `["firstbank:${legacyCard}","TWD","合成電信"]`,
      accountId: `firstbank:${accountId}`,
      history: [{ transactionId: legacyPurchase.recordKey }],
    });
    await db
      .prepare(
        "INSERT OR REPLACE INTO recurring_expense_snapshot (id, token, items) VALUES (1, 'before', ?)",
      )
      .bind(JSON.stringify([recurringItem(legacyCard)]))
      .run();
    expect(await calculateCurrentFinancialSnapshot(db)).toMatchObject({
      creditCardDebtTwd: 200,
    });

    const sync = async () => {
      await consolidateFirstbankCreditAccounts(db, now);
      const records = await alignStoredFirstbankCardTransactionIds(db, [
        ...current.bankAccounts.map((row) =>
          bankAccountRecord("firstbank", row, now),
        ),
        ...current.bankBalanceSnapshots.map((row) =>
          bankBalanceSnapshotRecord("firstbank", row, now),
        ),
        ...current.bankTransactions.map((row) =>
          bankTransactionRecord("firstbank", row, now),
        ),
        ...current.creditCardBills.map((row) =>
          creditCardBillRecord("firstbank", row, now),
        ),
      ]);
      const prepared = await prepareUnbilledCardWrite(
        db,
        "firstbank",
        records,
        {
          sourcePattern: "firstbank:card:tx:%",
          cardId: firstbankCardId,
        },
      );
      return persistStagedSyncWrite(db, prepared);
    };

    await consolidateFirstbankCreditAccounts(db, now);
    expect(await calculateCurrentFinancialSnapshot(db)).toMatchObject({
      creditCardDebtTwd: 700,
      debtBalancesComplete: true,
    });
    await sync();
    await sync();

    expect(await listBankAccounts(db)).toMatchObject([
      { sourceId: main, accountName: "第一銀行信用卡", balance: 0 },
    ]);
    const transactions = await listBankTransactions(db, 20);
    expect(
      transactions
        .map(({ amount, cardLast4 }) => [amount, cardLast4])
        .sort((left, right) => Number(left[0]) - Number(right[0])),
    ).toEqual([
      [-700, "1234"],
      [500, null],
      [700, null],
    ]);
    expect(
      (
        await db
          .prepare(
            "SELECT transaction_id, note FROM bank_transaction_preferences ORDER BY note",
          )
          .all()
      ).results,
    ).toEqual([
      { transaction_id: legacyPurchase.recordKey, note: "消費備註" },
      {
        transaction_id: transactions.find((tx) => tx.amount === 500)!.id,
        note: "繳款備註",
      },
    ]);
    expect(
      await db
        .prepare("SELECT account_id FROM recurring_expense_preferences")
        .first("account_id"),
    ).toBe("firstbank:credit:firstbank:main");
    const recurring = await db
      .prepare("SELECT token, items FROM recurring_expense_snapshot")
      .first<{ token: string; items: string }>();
    expect(recurring?.token).not.toBe("before");
    expect(JSON.parse(recurring!.items)).toEqual([recurringItem(main)]);
    expect(
      (
        await db
          .prepare(
            "SELECT billing_period, statement_amount, is_paid, payment_due_date FROM credit_card_bills ORDER BY billing_period",
          )
          .all()
      ).results,
    ).toEqual([
      {
        billing_period: "2026-07",
        statement_amount: 0,
        is_paid: 1,
        payment_due_date: "2026-07-18",
      },
      {
        billing_period: "2026-08",
        statement_amount: 700,
        is_paid: 1,
        payment_due_date: "2026-08-18",
      },
    ]);
    expect(
      (await db.prepare("PRAGMA foreign_key_check").all()).results,
    ).toEqual([]);
  });

  it("未出帳寫入平滑升級舊版 pending 列，且兩端發票衝突時保留不刪除", async () => {
    const account = bankAccountRecord(
      "hncb",
      { sourceId: "credit:hncb:1234", accountType: "credit", currency: "TWD" },
      now,
    );
    const makeTx = (
      sourceId: string,
      day: string,
      amount: number,
      status: "pending" | "posted",
      unbilled?: boolean,
    ) =>
      bankTransactionRecord(
        "hncb",
        {
          accountId: "credit:hncb:1234",
          sourceId,
          authorizedAt: day,
          postedDate: status === "posted" && !unbilled ? day : undefined,
          amount,
          currency: "TWD",
          description: "範例商店",
          status,
          raw: unbilled ? { unbilled: true } : {},
        },
        now,
      );
    // 舊版 D1 中三筆 pending 未出帳列：
    // 1. sameId：下次仍未出帳，以同 ID 直接升級為 posted
    // 2. merged：結帳後換了列號，合併進帳單列並移轉發票
    // 3. conflict：與帳單列各自連結不同發票，保留不合併
    const legacySameId = makeTx(
      "hncb:card:tx:v2:1234:2026-10-01:100:1",
      "2026-10-01",
      -100,
      "pending",
    );
    const legacyMerged = makeTx(
      "hncb:card:tx:v2:1234:2026-10-02:200:1",
      "2026-10-02",
      -200,
      "pending",
    );
    const legacyConflict = makeTx(
      "hncb:card:tx:v2:1234:2026-10-03:300:1",
      "2026-10-03",
      -300,
      "pending",
    );
    const billedConflict = makeTx(
      "hncb:card:tx:v2:1234:2026-10-03:300:9",
      "2026-10-03",
      -300,
      "posted",
    );
    await persistStagedSyncWrite(db, {
      records: [
        account,
        legacySameId,
        legacyMerged,
        legacyConflict,
        billedConflict,
      ],
    });
    await db.batch([
      ...["inv-merged", "inv-conflict-old", "inv-conflict-new"].map((id) =>
        db
          .prepare(
            `INSERT INTO invoices (id, connector_id, source_id, invoice_number, invoice_date, amount, created_at, updated_at)
             VALUES (?, 'einvoice', ?, ?, '2026-10-02', 200, ?, ?)`,
          )
          .bind(id, id, id, now, now),
      ),
      db
        .prepare(
          `INSERT INTO invoice_transaction_preferences (invoice_id, transaction_id, decision, created_at, updated_at)
           VALUES ('inv-merged', ?, 'linked', ?, ?)`,
        )
        .bind(legacyMerged.recordKey, now, now),
      db
        .prepare(
          `INSERT INTO invoice_transaction_preferences (invoice_id, transaction_id, decision, created_at, updated_at)
           VALUES ('inv-conflict-old', ?, 'linked', ?, ?)`,
        )
        .bind(legacyConflict.recordKey, now, now),
      db
        .prepare(
          `INSERT INTO invoice_transaction_preferences (invoice_id, transaction_id, decision, created_at, updated_at)
           VALUES ('inv-conflict-new', ?, 'linked', ?, ?)`,
        )
        .bind(billedConflict.recordKey, now, now),
    ]);

    const upgradedSameId = makeTx(
      "hncb:card:tx:v2:1234:2026-10-01:100:1",
      "2026-10-01",
      -100,
      "posted",
      true,
    );
    const billedMerged = makeTx(
      "hncb:card:tx:v2:1234:2026-10-02:200:8",
      "2026-10-02",
      -200,
      "posted",
    );
    const prepared = await prepareUnbilledCardWrite(
      db,
      "hncb",
      [upgradedSameId, billedMerged, billedConflict],
      {
        sourcePattern: "hncb:card:tx:v2:%",
        cardId: (row) => row.source_id.match(/^hncb:card:tx:v2:(\d{4}):/)?.[1],
      },
    );
    await persistStagedSyncWrite(db, prepared);

    const rows = await listBankTransactions(db, 20);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(legacySameId.recordKey)?.status).toBe("posted");
    expect(byId.has(legacyMerged.recordKey)).toBe(false);
    expect(byId.get(billedMerged.recordKey)?.status).toBe("posted");
    // 發票隨合併移轉至帳單列。
    expect(
      await db
        .prepare(
          "SELECT transaction_id FROM invoice_transaction_preferences WHERE invoice_id = 'inv-merged'",
        )
        .first("transaction_id"),
    ).toBe(billedMerged.recordKey);
    // 兩端皆已連結發票時不合併也不刪舊列。
    expect(byId.has(legacyConflict.recordKey)).toBe(true);
    expect(byId.has(billedConflict.recordKey)).toBe(true);
    expect(
      (await db.prepare("PRAGMA foreign_key_check").all()).results,
    ).toEqual([]);
  });

  it("富邦同卡同日同額的已出帳與未出帳各自保留不誤合併，華南不合併仍在未出帳清單的另一筆消費", async () => {
    // 1. 台北富邦（mergeAcrossIds: false）：同卡同日兩筆 252 元，A 已出帳（:1）、B 仍在未出帳（:2）。
    const fubonAccount = bankAccountRecord(
      "fubon",
      { sourceId: "credit:fubon:TWD", accountType: "credit", currency: "TWD" },
      now,
    );
    const fubonTx = (seq: 1 | 2, unbilled: boolean) =>
      bankTransactionRecord(
        "fubon",
        {
          accountId: "credit:fubon:TWD",
          sourceId: `fubon:card:tx:v1:9876:2026-10-05:-252:${seq}`,
          authorizedAt: "2026-10-05",
          postedDate: "2026-10-06",
          amount: -252,
          currency: "TWD",
          description: `富邦消費${seq}`,
          status: "posted",
          raw: { cardLast4: "9876", ...(unbilled ? { unbilled: true } : {}) },
        },
        now,
      );
    const writeFubon = async (records: SyncWriteRecord[]) => {
      const prepared = await prepareUnbilledCardWrite(db, "fubon", records, {
        sourcePattern: "fubon:card:tx:v1:%",
        cardId: (row) => row.source_id.match(/^fubon:card:tx:v1:(\d{4}):/)?.[1],
        mergeAcrossIds: false,
      });
      await persistStagedSyncWrite(db, prepared);
    };
    await writeFubon([fubonAccount, fubonTx(1, false), fubonTx(2, true)]);
    let fubonRows = (await listBankTransactions(db, 20)).filter(
      (row) => row.connectorId === "fubon",
    );
    expect(fubonRows).toHaveLength(2);
    expect(fubonRows.reduce((sum, row) => sum + row.amount, 0)).toBe(-504);
    // 下一期 B 也進入帳單，兩筆各自沿用 :1 與 :2，不遺失也不重複。
    await writeFubon([fubonTx(1, false), fubonTx(2, false)]);
    fubonRows = (await listBankTransactions(db, 20)).filter(
      (row) => row.connectorId === "fubon",
    );
    expect(fubonRows).toHaveLength(2);
    expect(fubonRows.reduce((sum, row) => sum + row.amount, 0)).toBe(-504);

    // 2. 華南（mergeAcrossIds: true）：同卡同日兩筆 252 元，先都在未出帳（u1, u2）；
    //    結帳後 A 進帳單（b1）、B 仍留在未出帳清單（u2）時，只合併離開未出帳的 u1，保留 u2。
    const hncbAccount = bankAccountRecord(
      "hncb",
      { sourceId: "credit:hncb:1234", accountType: "credit", currency: "TWD" },
      now,
    );
    const hncbTx = (no: number, unbilled: boolean) =>
      bankTransactionRecord(
        "hncb",
        {
          accountId: "credit:hncb:1234",
          sourceId: `hncb:card:tx:v2:1234:2026-10-05:252:${no}`,
          authorizedAt: "2026-10-05",
          postedDate: unbilled ? undefined : "2026-10-06",
          amount: -252,
          currency: "TWD",
          description: "合成商店",
          status: "posted",
          raw: unbilled ? { unbilled: true } : {},
        },
        now,
      );
    const writeHncb = async (records: SyncWriteRecord[]) => {
      const prepared = await prepareUnbilledCardWrite(db, "hncb", records, {
        sourcePattern: "hncb:card:tx:v2:%",
        cardId: (row) => row.source_id.match(/^hncb:card:tx:v2:(\d{4}):/)?.[1],
      });
      await persistStagedSyncWrite(db, prepared);
    };
    const u1 = hncbTx(1, true);
    const u2 = hncbTx(2, true);
    const b1 = hncbTx(11, false);
    const b2 = hncbTx(12, false);
    await writeHncb([hncbAccount, u1, u2]);
    // A 進帳單 b1，B 仍在未出帳 u2：只合併 u1 -> b1，u2 保留不誤合併。
    await db
      .prepare(
        `INSERT INTO manual_recurring_expenses(id,transaction_id,name,kind,amount,interval_months,next_date)
      VALUES ('plan',?,'測試','訂閱服務',100,1,'2026-01-01')`,
      )
      .bind(u1.recordKey)
      .run();
    await db
      .prepare(
        `INSERT OR REPLACE INTO recurring_expense_snapshot(id,token,items,analyzed_at)
      VALUES(1,'old',?,?)`,
      )
      .bind(
        JSON.stringify([{ history: [{ transactionId: u1.recordKey }] }]),
        now,
      )
      .run();
    await writeHncb([b1, u2]);
    expect(
      await db
        .prepare("SELECT analyzed_at,token FROM recurring_expense_snapshot")
        .first(),
    ).toEqual({ analyzed_at: null, token: expect.not.stringMatching(/^old$/) });
    expect(
      await db
        .prepare(
          "SELECT transaction_id FROM manual_recurring_expenses WHERE id='plan'",
        )
        .first("transaction_id"),
    ).toBe(b1.recordKey);
    let hncbRows = (await listBankTransactions(db, 20)).filter(
      (row) => row.connectorId === "hncb",
    );
    expect(hncbRows.map((row) => row.id).sort()).toEqual(
      [b1.recordKey, u2.recordKey].sort(),
    );
    // B 也結帳進帳單 b2：u2 合併進 b2，不撞已佔用的 b1。
    await writeHncb([b1, b2]);
    hncbRows = (await listBankTransactions(db, 20)).filter(
      (row) => row.connectorId === "hncb",
    );
    expect(hncbRows.map((row) => row.id).sort()).toEqual(
      [b1.recordKey, b2.recordKey].sort(),
    );
    expect(hncbRows.reduce((sum, row) => sum + row.amount, 0)).toBe(-504);

    // 3. 華南未出帳抓取失敗：cardUnbilledComplete 為 false，僅寫入成功取得的
    //    帳單，不執行跨 ID 合併，避免把同日同額的既有未出帳列誤刪。
    const novDetail = {
      txDateMM: "11",
      txDateDD: "05",
      valueDate: "11/06",
      txMemo: "合成商店",
      txAmount: "252",
      cardNoMask: "****1234",
    };
    const billA = { billYear: 2026, billMonth: 11, details: [novDetail] };
    const parseNov = (unbilled?: Record<string, unknown>, bills = [billA]) =>
      parseHncbApiData({ unbilled, bills }, new Date("2026-11-10T00:00:00Z"));
    const failedUnbilledParse = parseNov();
    expect(failedUnbilledParse.cardUnbilledComplete).toBe(false);
    // 只有標頭沒有明細、清單被截斷，或有帶日期的明細列解析失敗時，皆不可視為完整。
    for (const unbilled of [
      { creditLimit: "10,000" },
      { details: [novDetail], moreDataFlag: true },
      { details: [novDetail, { ...novDetail, txAmount: "格式異常" }] },
    ])
      expect(parseNov(unbilled).cardUnbilledComplete).toBe(false);
    expect(parseNov({ noBill: true }).cardUnbilledComplete).toBe(true);
    const recoveredParse = parseNov({ details: [novDetail] });
    expect(recoveredParse.cardUnbilledComplete).toBe(true);
    // 先把未出帳 B 寫進 D1，再模擬未出帳頁抓取失敗只回傳帳單 A。
    const writeHncbParsed = async (
      data: ReturnType<typeof parseHncbApiData>,
    ) => {
      const records = [
        ...data.bankAccounts.map((row) => bankAccountRecord("hncb", row, now)),
        ...data.bankTransactions.map((row) =>
          bankTransactionRecord("hncb", row, now),
        ),
      ];
      const prepared = await prepareUnbilledCardWrite(db, "hncb", records, {
        sourcePattern: "hncb:card:tx:%",
        cardId: (row) => row.card_last4 ?? "main",
        mergeAcrossIds: data.cardUnbilledComplete,
      });
      await persistStagedSyncWrite(db, prepared);
    };
    const initialUnbilledB = parseNov({ details: [novDetail] }, []);
    await writeHncbParsed(initialUnbilledB);
    await writeHncbParsed(failedUnbilledParse);
    // 未出帳抓取失敗後，A 與 B 都還在，總額為 -504。
    let novHncbRows = (await listBankTransactions(db, 20)).filter(
      (row) => row.connectorId === "hncb" && row.authorizedAt === "2026-11-05",
    );
    expect(novHncbRows).toHaveLength(2);
    expect(novHncbRows.reduce((sum, row) => sum + row.amount, 0)).toBe(-504);
    // 未出帳頁恢復後，A 與 B 仍各自保留，不重複也不遺失。
    await writeHncbParsed(recoveredParse);
    novHncbRows = (await listBankTransactions(db, 20)).filter(
      (row) => row.connectorId === "hncb" && row.authorizedAt === "2026-11-05",
    );
    expect(novHncbRows).toHaveLength(2);
    expect(novHncbRows.reduce((sum, row) => sum + row.amount, 0)).toBe(-504);
    expect(
      (await db.prepare("PRAGMA foreign_key_check").all()).results,
    ).toEqual([]);
  });

  it("華南 v3 未出帳配對：已出帳不被重送降級，舊 v2 未出帳合併進 v3 帳單", async () => {
    const account = bankAccountRecord(
      "hncb",
      { sourceId: "credit:hncb:main", accountType: "credit", currency: "TWD" },
      now,
    );
    const makeTx = (
      sourceId: string,
      day: string,
      amount: number,
      description: string,
      unbilled?: boolean,
    ) =>
      bankTransactionRecord(
        "hncb",
        {
          accountId: "credit:hncb:main",
          sourceId,
          authorizedAt: day,
          postedDate: unbilled ? undefined : day,
          amount,
          currency: "TWD",
          description,
          status: "posted",
          cardLast4: "4242",
          raw: unbilled ? { unbilled: true } : {},
        },
        now,
      );
    // 與 sync.ts 相同的配對設定：pattern 與 cardId 同時涵蓋 v2、v3，
    // 只合併進本次取得的帳單列。
    const write = async (records: SyncWriteRecord[]) => {
      const prepared = await prepareUnbilledCardWrite(db, "hncb", records, {
        sourcePattern: "hncb:card:tx:%",
        cardId: (row) => row.card_last4 ?? "main",
        mergeIntoIncomingBilledOnly: true,
      });
      await persistStagedSyncWrite(db, prepared);
    };
    const hncbRows = async (day: string) =>
      (await listBankTransactions(db, 50)).filter(
        (row) => row.connectorId === "hncb" && row.authorizedAt === day,
      );

    // 1. 已出帳 v3 帳單列，之後同 ID 未出帳重送不得降級覆寫。
    const billedV3 = makeTx(
      "hncb:card:tx:v3:4242:2026-10-05:500:bill:2026-10:0",
      "2026-10-05",
      -500,
      "商店甲",
    );
    await write([account, billedV3]);
    const resentUnbilledSameId = makeTx(
      "hncb:card:tx:v3:4242:2026-10-05:500:bill:2026-10:0",
      "2026-10-05",
      -500,
      "商店甲",
      true,
    );
    await write([resentUnbilledSameId]);
    let rows = await hncbRows("2026-10-05");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.postedDate).toBe("2026-10-05");
    const storedBilled = await db
      .prepare("SELECT raw_payload FROM bank_transactions WHERE id = ?")
      .bind(billedV3.recordKey)
      .first<{ raw_payload: string }>();
    expect(JSON.parse(storedBilled!.raw_payload)).not.toMatchObject({
      unbilled: true,
    });

    // 2. 舊 v2 未出帳結帳後以 v3 帳單 ID 回來（商店名稱不同）：
    //    離開未出帳清單後合併進本次帳單列，不重複計入。
    const legacyUnbilled = makeTx(
      "hncb:card:tx:v2:4242:2026-10-06:600:7",
      "2026-10-06",
      -600,
      "商店乙舊名",
      true,
    );
    await write([legacyUnbilled]);
    const billedV3Next = makeTx(
      "hncb:card:tx:v3:4242:2026-10-06:600:bill:2026-10:0",
      "2026-10-06",
      -600,
      "商店乙",
    );
    await write([billedV3Next]);
    rows = await hncbRows("2026-10-06");
    expect(rows.map((row) => row.id)).toEqual([billedV3Next.recordKey]);

    // 3. 同卡同日同額：A 已出帳、B 未出帳；帳單查詢失敗回空清單
    //    （本次只有未出帳清單且 B 已離開）時，不把 B 誤合併進 A。
    const billedA = makeTx(
      "hncb:card:tx:v3:4242:2026-10-07:700:bill:2026-10:0",
      "2026-10-07",
      -700,
      "商店丙",
    );
    const unbilledB = makeTx(
      "hncb:card:tx:v3:4242:2026-10-07:700:unbilled:0",
      "2026-10-07",
      -700,
      "商店丁",
      true,
    );
    await write([billedA, unbilledB]);
    expect(await hncbRows("2026-10-07")).toHaveLength(2);
    // 下次未出帳清單已無 B、帳單也查不到（空清單）：兩筆都保留。
    await write([]);
    rows = await hncbRows("2026-10-07");
    expect(rows.map((row) => row.id).sort()).toEqual(
      [billedA.recordKey, unbilledB.recordKey].sort(),
    );
    // 之後取得 B 的帳單列，B 才合併進去，A 不受影響。
    const billedB = makeTx(
      "hncb:card:tx:v3:4242:2026-10-07:700:bill:2026-11:0",
      "2026-10-07",
      -700,
      "商店丁",
    );
    await write([billedB]);
    rows = await hncbRows("2026-10-07");
    expect(rows.map((row) => row.id).sort()).toEqual(
      [billedA.recordKey, billedB.recordKey].sort(),
    );
    expect(
      (await db.prepare("PRAGMA foreign_key_check").all()).results,
    ).toEqual([]);
  });

  it("實體卡帳戶歸戶至主帳戶後，來源再次送出實體卡帳戶仍更新同一筆快照、帳單與交易", async () => {
    const write = (
      cardLast4: "main" | "1234",
      balance: number,
      asOfAt: string,
    ) => {
      const accountId = `credit:hncb:${cardLast4}`;
      const activity =
        cardLast4 === "1234"
          ? [
              creditCardBillRecord(
                "hncb",
                {
                  accountId,
                  sourceId: "hncb:card:bill:2026-10",
                  billingPeriod: "2026-10",
                  statementAmount: -balance,
                  currency: "TWD",
                },
                now,
              ),
              bankTransactionRecord(
                "hncb",
                {
                  accountId,
                  sourceId: "hncb:card:tx:v2:1234:2026-10-05:252:1",
                  authorizedAt: "2026-10-05",
                  postedDate: "2026-10-06",
                  description: "合成商店",
                  amount: -252,
                  currency: "TWD",
                  status: "posted",
                },
                now,
              ),
            ]
          : [];
      return persistStagedSyncWrite(db, {
        records: [
          bankAccountRecord(
            "hncb",
            { sourceId: accountId, accountType: "credit", currency: "TWD" },
            now,
          ),
          bankBalanceSnapshotRecord(
            "hncb",
            {
              accountId,
              sourceId: `snapshot:hncb:credit:${cardLast4}`,
              balance,
              currency: "TWD",
              asOfAt,
            },
            now,
          ),
          ...activity,
        ],
        afterPromoteStatements:
          cardLast4 === "main"
            ? [
                "bank_transactions",
                "bank_balance_snapshots",
                "credit_card_bills",
              ].map((table) =>
                db
                  .prepare(`UPDATE ${table} SET account_id = ?`)
                  .bind("hncb:credit:hncb:main"),
              )
            : [],
      });
    };
    const rows = async (table: string, columns: string) =>
      (
        await db
          .prepare(
            `SELECT ${columns} FROM ${table} WHERE connector_id = 'hncb' ORDER BY id`,
          )
          .all()
      ).results;
    const main = "hncb:credit:hncb:main";

    await write("1234", -100, "2026-10-01T00:00:00Z");
    await write("main", -200, "2026-10-02T00:00:00Z");
    expect(await write("1234", -300, "2026-10-03T00:00:00Z")).toMatchObject({
      bankTransactions: 0,
    });

    expect(
      await rows("bank_balance_snapshots", "account_id, source_id, balance"),
    ).toEqual([
      {
        account_id: main,
        source_id: "snapshot:hncb:credit:1234",
        balance: -300,
      },
      {
        account_id: main,
        source_id: "snapshot:hncb:credit:main",
        balance: -200,
      },
    ]);
    expect(
      await rows("credit_card_bills", "account_id, statement_amount"),
    ).toEqual([{ account_id: main, statement_amount: 300 }]);
    expect(await rows("bank_transactions", "account_id")).toEqual([
      { account_id: main },
    ]);
    expect(
      (await db.prepare("PRAGMA foreign_key_check").all()).results,
    ).toEqual([]);
  });

  it("玉山即時授權與未入帳明細接到入帳，跨來源店名不同仍保留單筆及所有使用者設定", async () => {
    const sourceId = "credit:esun:main";
    const card = bankAccountRecord(
      "esun",
      {
        sourceId,
        accountName: "玉山信用卡",
        accountType: "credit",
        currency: "TWD",
      },
      now,
    );
    const make = (
      feed: "realtime" | "history",
      name: string,
      status: "pending" | "posted",
      cardLast4 = "1234",
    ) =>
      bankTransactionRecord(
        "esun",
        {
          accountId: sourceId,
          sourceId: `2026-10-05T00:00:00.000Z:credit:esun:${cardLast4}:${name}:252:TWD:1`,
          authorizedAt:
            feed === "realtime" ? "2026-10-04T16:30:00Z" : "2026-10-05",
          postedDate: status === "posted" ? "2026-10-06" : undefined,
          status,
          amount: -252,
          currency: "TWD",
          description: name,
          cardLast4,
          raw: { esunFeed: feed },
        },
        now,
      );
    const pending = make("realtime", "付款通道", "pending"),
      history = make("history", "原店名", "pending"),
      posted = make("history", "正式分店", "posted");
    await persistStagedSyncWrite(db, { records: [card, pending] });
    await db.batch([
      db
        .prepare(
          "INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, created_at, updated_at) VALUES (?, 1, 't', 't')",
        )
        .bind(pending.recordKey),
      db
        .prepare(
          "INSERT INTO classification_overrides VALUES ('esun-category', 'bank_transaction', ?, 'food', 't', 't')",
        )
        .bind(pending.recordKey),
      db
        .prepare(
          "UPDATE bank_transaction_preferences SET note = '代墊同事午餐' WHERE transaction_id = ?",
        )
        .bind(pending.recordKey),
      db.prepare(
        "INSERT INTO invoices (id, connector_id, source_id, invoice_date, amount, created_at, updated_at) VALUES ('esun-invoice', 'einvoice', 'esun-invoice', '2026-10-05', 252, 't', 't')",
      ),
      db
        .prepare(
          "INSERT INTO invoice_transaction_preferences VALUES ('esun-invoice', ?, 'linked', 't', 't')",
        )
        .bind(pending.recordKey),
    ]);
    const write = async (records: SyncWriteRecord[]) =>
      persistStagedSyncWrite(
        db,
        await prepareEsunAuthorizationWrite(db, records),
      );
    await write([history, posted]);
    for (const records of [
      [pending, history, posted],
      [
        {
          ...pending,
          payload: {
            ...pending.payload,
            status: "posted",
            posted_date: "2026-10-06",
          },
        },
      ],
      [posted],
    ])
      await write(records);
    expect(await listBankTransactions(db, 20)).toMatchObject([
      {
        id: posted.recordKey,
        status: "posted",
        amount: -252,
        authorizedAt: "2026-10-04T16:30:00Z",
        calculationPreference: 1,
        note: "代墊同事午餐",
      },
    ]);
    // 備註搬到入帳交易；之後重送同一組配對不會把舊內容再附加回使用者改過的備註。
    await db
      .prepare(
        "UPDATE bank_transaction_preferences SET note = '代墊同事午餐，已收回' WHERE transaction_id = ?",
      )
      .bind(posted.recordKey)
      .run();
    await write([pending, history, posted]);
    expect(
      (
        await db
          .prepare(
            "SELECT transaction_id, note FROM bank_transaction_preferences WHERE note IS NOT NULL",
          )
          .all()
      ).results,
    ).toEqual([
      { transaction_id: posted.recordKey, note: "代墊同事午餐，已收回" },
    ]);
    expect(
      await db
        .prepare(
          "SELECT category_id FROM classification_overrides WHERE target_id = ?",
        )
        .bind(posted.recordKey)
        .first("category_id"),
    ).toBe("food");
    expect(
      await db
        .prepare(
          "SELECT transaction_id FROM invoice_transaction_preferences WHERE invoice_id = 'esun-invoice'",
        )
        .first("transaction_id"),
    ).toBe(posted.recordKey);
    expect(
      (await db.prepare("PRAGMA foreign_key_check").all()).results,
    ).toEqual([]);
  });

  it("玉山未結帳明細結帳後改名仍保留單筆與使用者設定，同時存在的同額消費不合併", async () => {
    const sourceId = "credit:esun:main";
    const make = (
      feed: "realtime" | "history",
      name: string,
      acfg: "未入帳" | "已入帳",
    ) =>
      bankTransactionRecord(
        "esun",
        {
          accountId: sourceId,
          sourceId: `2026-10-05T00:00:00.000Z:credit:esun:1234:${name}:252:TWD:1`,
          authorizedAt:
            feed === "realtime" ? "2026-10-05T04:30:00Z" : "2026-10-05",
          postedDate:
            feed === "realtime"
              ? undefined
              : acfg === "已入帳"
                ? "2026-10-07"
                : "2026-10-05",
          status: feed === "realtime" ? "pending" : "posted",
          amount: -252,
          currency: "TWD",
          description: name,
          cardLast4: "1234",
          raw: { esunFeed: feed, acfg },
        },
        now,
      );
    const realtime = make("realtime", "付款通道", "未入帳");
    const unbilled = make("history", "原店名", "未入帳");
    const billed = make("history", "正式分店", "已入帳");
    const other = make("history", "另一家店", "未入帳");
    const write = async (records: SyncWriteRecord[]) =>
      persistStagedSyncWrite(
        db,
        await prepareEsunAuthorizationWrite(db, records),
      );
    await persistStagedSyncWrite(db, {
      records: [
        bankAccountRecord(
          "esun",
          { sourceId, accountType: "credit", currency: "TWD" },
          now,
        ),
      ],
    });
    await write([realtime]);
    await write([unbilled]);
    expect(await listBankTransactions(db, 20)).toMatchObject([
      { id: unbilled.recordKey, status: "posted" },
    ]);
    await db
      .prepare(
        "INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, note, created_at, updated_at) VALUES (?, 1, '代墊', 't', 't')",
      )
      .bind(unbilled.recordKey)
      .run();

    const merged = {
      id: billed.recordKey,
      description: "正式分店",
      status: "posted",
      postedDate: "2026-10-07",
      authorizedAt: "2026-10-05T04:30:00Z",
      calculationPreference: 1,
      note: "代墊",
    };
    // 結帳後改名；之後重送正式明細、只收到舊的未結帳資料或即時消費，都維持同一筆。
    for (const records of [[billed], [billed], [unbilled], [realtime]]) {
      await write(records);
      expect(await listBankTransactions(db, 20)).toMatchObject([merged]);
    }

    // 同日同額但仍在未結帳清單中的是另一筆消費；結帳後店名不變也不會重複。
    await write([billed, other]);
    expect(await listBankTransactions(db, 20)).toHaveLength(2);
    await write([billed, make("history", "另一家店", "已入帳")]);
    await write([other]);
    const rows = await listBankTransactions(db, 20);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === other.recordKey)).toMatchObject({
      status: "posted",
      postedDate: "2026-10-07",
    });

    // 首次同步即同時出現的同額消費，不因一筆已結帳而合併。
    await db.batch([
      db.prepare("DELETE FROM bank_transaction_preferences"),
      db.prepare("DELETE FROM bank_transactions"),
    ]);
    await write([billed, unbilled]);
    await write([billed, unbilled]);
    expect(await listBankTransactions(db, 20)).toHaveLength(2);
    // 未結帳的那筆之後改名結帳，設定跟到新出現的明細，不錯移到先前並存的消費。
    await db
      .prepare(
        "INSERT INTO bank_transaction_preferences (transaction_id, note, created_at, updated_at) VALUES (?, '第二筆', 't', 't')",
      )
      .bind(unbilled.recordKey)
      .run();
    await write([billed]);
    expect(await listBankTransactions(db, 20)).toHaveLength(2);
    // 店名排序在既有明細之後，確認不是依排序碰巧配對正確。
    const renamed = make("history", "＿改名分店", "已入帳");
    expect(renamed.recordKey > billed.recordKey).toBe(true);
    await write([billed, renamed]);
    const separate = await listBankTransactions(db, 20);
    expect(new Map(separate.map((row) => [row.id, row.note]))).toEqual(
      new Map([
        [billed.recordKey, null],
        [renamed.recordKey, "第二筆"],
      ]),
    );
  });

  it("華南存款以集保為準，保留交易與扣款設定，並由 migration 0092 清除誤建帳戶", async () => {
    const hncbDeposit = "bank:hncb:000000001234:TWD";
    const hncbOnly = "bank:hncb:000000005678:TWD";
    const phantom = "bank:hncb:20261102230000:TWD";
    const card = "credit:hncb:main";
    const tdccDeposit = "bank:008:000000001234:TWD";
    const deposit = (sourceId: string, balanceStr: string) => [
      bankAccountRecord(
        "hncb",
        {
          sourceId,
          accountType: "savings",
          currency: "TWD",
          raw: { balanceStr },
        },
        now,
      ),
      bankBalanceSnapshotRecord(
        "hncb",
        {
          accountId: sourceId,
          sourceId: `snapshot:${sourceId}`,
          balance: Number(balanceStr),
          currency: "TWD",
          asOfAt: now,
        },
        now,
      ),
    ];
    const tdccAccount = bankAccountRecord(
      "tdcc",
      { sourceId: tdccDeposit, accountType: "checking", currency: "TWD" },
      now,
    );
    tdccAccount.payload.bank_code = "008";
    tdccAccount.payload.account_last4 = "1234";
    await persistStagedSyncWrite(db, {
      records: [
        ...deposit(hncbDeposit, "1000"),
        ...deposit(hncbOnly, "50"),
        ...deposit(phantom, ""),
        bankAccountRecord(
          "hncb",
          { sourceId: card, accountType: "credit", currency: "TWD" },
          now,
        ),
        tdccAccount,
        bankTransactionRecord(
          "tdcc",
          {
            accountId: tdccDeposit,
            sourceId: "deposit-transaction",
            postedDate: "2026-08-31",
            amount: -100,
            currency: "TWD",
          },
          now,
        ),
      ],
    });
    // 舊版連結方向：集保指向華南，扣款帳戶也設定為華南存款帳戶。
    await db.batch([
      db
        .prepare(
          "UPDATE bank_accounts SET canonical_account_id = ? WHERE id = ?",
        )
        .bind(`hncb:${hncbDeposit}`, `tdcc:${tdccDeposit}`),
      db
        .prepare(
          "INSERT INTO bank_account_payment_accounts (account_id, payment_account_id, created_at, updated_at) VALUES (?, ?, 't', 't')",
        )
        .bind(`hncb:${card}`, `hncb:${hncbDeposit}`),
    ]);

    const expectTdccPreferred = async () => {
      const accounts = await getBankAccounts(db);
      expect(accounts.map((item) => item.id).sort()).toEqual([
        `hncb:${hncbOnly}`,
        `hncb:${card}`,
        `tdcc:${tdccDeposit}`,
      ]);
      expect(accounts.find((item) => item.id === `hncb:${card}`)).toMatchObject(
        {
          paymentAccountId: `tdcc:${tdccDeposit}`,
          paymentAccountSource: "manual",
        },
      );
      expect(
        (await getBankPage(db, 20)).transactions.map((item) => item.accountId),
      ).toEqual([`tdcc:${tdccDeposit}`]);
    };

    const sql = readFileSync(
      resolve(
        process.cwd(),
        "migrations/0092_prefer_tdcc_for_hncb_deposits.sql",
      ),
      "utf8",
    );
    await db.batch(
      unstable_splitSqlQuery(sql)
        .filter((statement) => statement.trim())
        .map((statement) => db.prepare(statement)),
    );
    await expectTdccPreferred();

    // 之後任一來源同步都維持同樣的方向。
    await linkCanonicalBankAccountsStatement(db).run();
    await expectTdccPreferred();
  });

  it("集保幣別不明且餘額為 0 的帳戶不顯示，重複同步不觸發重算，有餘額時恢復；既有帳戶由 migration 0095 停用", async () => {
    const syncTdcc = (balanceAmt: string, asOfAt: string) => {
      const snapshot = normalizeTdccSnapshot({
        stockPayload: {},
        fundPayload: {},
        trendPayload: null,
        asOfAt,
        bankBalancesPayload: {
          tspAccountInfos: [
            {
              bankId: "008",
              tspAccount: [
                { accountNo: "000000001111", currency: "NAN", balanceAmt },
                {
                  accountNo: "000000002222",
                  accountType: "活期儲蓄存款",
                  currency: "TWD",
                  balanceAmt: "0.00",
                },
              ],
            },
          ],
        } as Parameters<typeof normalizeTdccSnapshot>[0]["bankBalancesPayload"],
      });
      return persistStagedSyncWrite(db, {
        records: [
          ...snapshot.bankAccounts.map((row) =>
            bankAccountRecord("tdcc", row, asOfAt),
          ),
          ...snapshot.bankBalanceSnapshots.map((row) =>
            bankBalanceSnapshotRecord("tdcc", row, asOfAt),
          ),
        ],
      });
    };
    const unknown = "settlement:008:000000001111:NAN";
    const twd = "settlement:008:000000002222:TWD";
    const visible = async () =>
      (await getBankAccounts(db)).map((item) => item.sourceId).sort();
    const revision = () =>
      db.prepare("SELECT revision FROM bank_result_state").first("revision");

    await syncTdcc("0", "2026-12-01T00:00:00.000Z");
    expect(await visible()).toEqual([twd]);
    const before = await revision();
    await syncTdcc("0", "2026-12-02T00:00:00.000Z");
    expect(await visible()).toEqual([twd]);
    expect(await revision()).toBe(before);

    await syncTdcc("0.5", "2026-12-03T00:00:00.000Z");
    expect(await visible()).toEqual([unknown, twd]);
    expect(
      Object.fromEntries(
        (await getBankAccounts(db)).map((row) => [
          row.sourceId,
          row.accountName,
        ]),
      ),
    ).toEqual({
      [unknown]: "末四碼 1111",
      [twd]: "活期儲蓄存款 末四碼 2222",
    });

    const migrate = () =>
      db.batch(
        unstable_splitSqlQuery(
          readFileSync(
            resolve(
              process.cwd(),
              "migrations/0095_deactivate_unknown_currency_accounts.sql",
            ),
            "utf8",
          ),
        )
          .filter((statement) => statement.trim())
          .map((statement) => db.prepare(statement)),
      );
    // 舊網銀寫入的存款帳戶，幣別欄位空白。
    await persistStagedSyncWrite(db, {
      records: [
        { accountNo: "000000003333", balanceStr: "0.00", balance: 0 },
        { accountNo: "000000004444", balanceStr: "50.00", balance: 50 },
      ].map((raw) =>
        bankAccountRecord(
          "hncb",
          {
            sourceId: `bank:hncb:${raw.accountNo}:TWD`,
            accountType: "savings",
            currency: "TWD",
            raw: { ...raw, currencyStr: "" },
          },
          now,
        ),
      ),
    });
    // 還原成舊版寫入的狀態：所有帳戶都未停用。
    await db.prepare("UPDATE bank_accounts SET inactive_at = NULL").run();
    await migrate();
    expect(await visible()).toEqual([
      "bank:hncb:000000004444:TWD",
      unknown,
      twd,
    ]);

    // 餘額無效時無法確認為 0，同步與 migration 都不停用。
    for (const invalid of ["", "--"]) {
      await syncTdcc(invalid, "2026-12-03T12:00:00.000Z");
      expect(await visible()).toContain(unknown);
      await migrate();
      expect(await visible()).toContain(unknown);
    }

    await syncTdcc("0.00", "2026-12-04T00:00:00.000Z");
    await db.prepare("UPDATE bank_accounts SET inactive_at = NULL").run();
    await migrate();
    expect(await visible()).toEqual(["bank:hncb:000000004444:TWD", twd]);
  });

  it("集保 tspTimeAccounts 同步為定存帳戶與餘額快照，過濾隱藏項目且不與活存誤連", async () => {
    const asOfAt = "2026-12-31T07:20:56.000Z";
    const snapshot = normalizeTdccSnapshot({
      stockPayload: {},
      fundPayload: {},
      trendPayload: null,
      asOfAt,
      bankBalancesPayload: {
        tspAccountInfos: [
          {
            bankId: "812",
            tspAccount: [
              {
                accountNo: "000000001234",
                accountType: "台幣活存帳戶",
                currency: "TWD",
                balanceAmt: "100",
                isShow: true,
              },
            ],
            tspTimeAccounts: [
              {
                accountNo: "000000001234",
                receiptNo: "",
                accountType: "",
                currency: "TWD",
                amount: "50000.0",
                valueDate: "20260101",
                maturityDate: "20270101",
                isShow: true,
              },
              {
                accountNo: "000000005678",
                receiptNo: "R001",
                accountType: "整存整付",
                currency: "TWD",
                amount: "20000.0",
                valueDate: "20250701",
                maturityDate: "20270101",
                isShow: true,
              },
              {
                accountNo: "000000009999",
                receiptNo: "",
                accountType: "",
                currency: "TWD",
                amount: "1000.0",
                isShow: false,
              },
            ],
          },
        ],
      },
    });
    await persistStagedSyncWrite(db, {
      records: [
        bankAccountRecord(
          "taishin",
          {
            sourceId: "bank:taishin:1234:hash:TWD",
            accountType: "savings",
            currency: "TWD",
          },
          asOfAt,
        ),
        ...snapshot.bankAccounts.map((row) =>
          bankAccountRecord("tdcc", row, asOfAt),
        ),
        ...snapshot.bankBalanceSnapshots.map((row) =>
          bankBalanceSnapshotRecord("tdcc", row, asOfAt),
        ),
      ],
    });
    await linkCanonicalBankAccountsStatement(db).run();

    const accounts = await db
      .prepare(
        `SELECT source_id, account_name, account_type, opened_date, maturity_date, canonical_account_id
         FROM bank_accounts
         WHERE connector_id = 'tdcc'
         ORDER BY source_id`,
      )
      .all<{
        source_id: string;
        account_name: string;
        account_type: string;
        opened_date: string | null;
        maturity_date: string | null;
        canonical_account_id: string | null;
      }>();
    expect(
      accounts.results.map((row) => ({
        sourceId: row.source_id,
        accountName: row.account_name,
        accountType: row.account_type,
        openedDate: row.opened_date,
        maturityDate: row.maturity_date,
        linked: row.canonical_account_id !== null,
      })),
    ).toEqual([
      {
        sourceId: "settlement:812:000000001234:TWD",
        accountName: "台幣活存帳戶 末四碼 1234",
        accountType: "checking",
        openedDate: null,
        maturityDate: null,
        linked: true,
      },
      {
        sourceId: "settlement:812:000000001234:time:2026-01-01:2027-01-01:TWD",
        accountName: "定存 末四碼 1234",
        accountType: "time_deposit",
        openedDate: "2026-01-01",
        maturityDate: "2027-01-01",
        linked: false,
      },
      {
        sourceId: "settlement:812:000000005678:time:R001:TWD",
        accountName: "整存整付 末四碼 5678",
        accountType: "time_deposit",
        openedDate: "2025-07-01",
        maturityDate: "2027-01-01",
        linked: false,
      },
    ]);

    const balances = await db
      .prepare(
        `SELECT account_id, balance FROM bank_balance_snapshots
         WHERE connector_id = 'tdcc'
         ORDER BY account_id`,
      )
      .all<{ account_id: string; balance: number }>();
    expect(balances.results).toEqual([
      { account_id: "tdcc:settlement:812:000000001234:TWD", balance: 100 },
      {
        account_id:
          "tdcc:settlement:812:000000001234:time:2026-01-01:2027-01-01:TWD",
        balance: 50000,
      },
      {
        account_id: "tdcc:settlement:812:000000005678:time:R001:TWD",
        balance: 20000,
      },
    ]);

    // 已停用的直接銀行定存（起訖日不同）不應吸收新的 TDCC 定存。
    await persistStagedSyncWrite(db, {
      records: [
        bankAccountRecord(
          "taishin",
          {
            sourceId: "bank:taishin:5678:closed:TWD",
            accountType: "time_deposit",
            currency: "TWD",
            openedDate: "2024-01-01",
            maturityDate: "2025-01-01",
            inactiveAt: "2026-12-01T00:00:00.000Z",
          },
          asOfAt,
        ),
      ],
    });
    await linkCanonicalBankAccountsStatement(db).run();
    const tdcc5678 = await db
      .prepare(
        `SELECT canonical_account_id FROM bank_accounts
         WHERE source_id = 'settlement:812:000000005678:time:R001:TWD'`,
      )
      .first<{ canonical_account_id: string | null }>();
    expect(tdcc5678?.canonical_account_id).toBeNull();

    // 起息日與到期日皆相同的已停用直接銀行定存（例如到期當日直接銀行先同步失效）仍維持連結，
    // 且優先於同末四碼但日期不同的啟用中定存。
    await persistStagedSyncWrite(db, {
      records: [
        bankAccountRecord(
          "taishin",
          {
            sourceId: "bank:taishin:5678:other-active:TWD",
            accountType: "time_deposit",
            currency: "TWD",
            openedDate: "2026-06-01",
            maturityDate: "2027-06-01",
          },
          asOfAt,
        ),
        bankAccountRecord(
          "taishin",
          {
            sourceId: "bank:taishin:5678:same-matured:TWD",
            accountType: "time_deposit",
            currency: "TWD",
            openedDate: "2025-07-01",
            maturityDate: "2027-01-01",
            inactiveAt: "2027-01-01T00:00:00.000Z",
          },
          asOfAt,
        ),
      ],
    });
    await linkCanonicalBankAccountsStatement(db).run();
    const tdcc5678Linked = await db
      .prepare(
        `SELECT canonical_account_id FROM bank_accounts
         WHERE source_id = 'settlement:812:000000005678:time:R001:TWD'`,
      )
      .first<{ canonical_account_id: string | null }>();
    expect(tdcc5678Linked?.canonical_account_id).toBe(
      "taishin:bank:taishin:5678:same-matured:TWD",
    );

    // 銀行查詢失敗（execStatue != 0000）時不可誤停用既有定存。
    const failedSnapshot = normalizeTdccSnapshot({
      stockPayload: {},
      fundPayload: {},
      trendPayload: null,
      asOfAt: "2027-01-01T00:00:00.000Z",
      bankBalancesPayload: {
        tspAccountInfos: [
          {
            bankId: "812",
            execStatue: "9999",
            tspTimeAccounts: [],
          },
        ],
      },
    });
    expect(failedSnapshot.failedBankBalanceBankIds).toEqual(["812"]);
    expect(
      await absentTdccTimeDepositRecords(
        db,
        failedSnapshot,
        "2027-01-01T00:00:00.000Z",
      ),
    ).toEqual([]);

    // 完整清單中改為 isShow: false（或消失）的定存會停用並補寫零餘額快照。
    const later = "2027-01-02T00:00:00.000Z";
    const nextSnapshot = normalizeTdccSnapshot({
      stockPayload: {},
      fundPayload: {},
      trendPayload: null,
      asOfAt: later,
      bankBalancesPayload: {
        tspAccountInfos: [
          {
            bankId: "812",
            execStatue: "0000",
            tspAccount: [
              {
                accountNo: "000000001234",
                accountType: "台幣活存帳戶",
                currency: "TWD",
                balanceAmt: "100",
                isShow: true,
              },
            ],
            tspTimeAccounts: [
              {
                accountNo: "000000001234",
                receiptNo: "",
                accountType: "",
                currency: "TWD",
                amount: "50000.0",
                valueDate: "20260101",
                maturityDate: "20270101",
                isShow: false,
              },
              {
                accountNo: "000000005678",
                receiptNo: "R001",
                accountType: "整存整付",
                currency: "TWD",
                amount: "20000.0",
                valueDate: "20250701",
                maturityDate: "20270101",
                isShow: true,
              },
            ],
          },
        ],
      },
    });
    const absentRecords = await absentTdccTimeDepositRecords(
      db,
      nextSnapshot,
      later,
    );
    await persistStagedSyncWrite(db, {
      records: [
        ...nextSnapshot.bankAccounts.map((row) =>
          bankAccountRecord("tdcc", row, later),
        ),
        ...nextSnapshot.bankBalanceSnapshots.map((row) =>
          bankBalanceSnapshotRecord("tdcc", row, later),
        ),
        ...absentRecords,
      ],
    });
    await linkCanonicalBankAccountsStatement(db).run();

    const closedTdcc = await db
      .prepare(
        `SELECT inactive_at FROM bank_accounts
         WHERE source_id = 'settlement:812:000000001234:time:2026-01-01:2027-01-01:TWD'`,
      )
      .first<{ inactive_at: string | null }>();
    expect(closedTdcc?.inactive_at).toBe(later);

    const latestClosedBalance = await db
      .prepare(
        `SELECT balance FROM bank_balance_snapshots
         WHERE account_id = 'tdcc:settlement:812:000000001234:time:2026-01-01:2027-01-01:TWD'
         ORDER BY as_of_at DESC LIMIT 1`,
      )
      .first<{ balance: number }>();
    expect(latestClosedBalance?.balance).toBe(0);

    // 銀行完全離開完整 TSP006 回應（tspAccountInfos: []）時，該行剩餘定存亦會停用並補寫零餘額。
    const emptiedAt = "2027-01-03T00:00:00.000Z";
    const emptySnapshot = normalizeTdccSnapshot({
      stockPayload: {},
      fundPayload: {},
      trendPayload: null,
      asOfAt: emptiedAt,
      bankBalancesPayload: {
        tspAccountInfos: [],
      },
    });
    await persistStagedSyncWrite(db, {
      records: await absentTdccTimeDepositRecords(db, emptySnapshot, emptiedAt),
    });
    const closedR001 = await db
      .prepare(
        `SELECT inactive_at FROM bank_accounts
         WHERE source_id = 'settlement:812:000000005678:time:R001:TWD'`,
      )
      .first<{ inactive_at: string | null }>();
    expect(closedR001?.inactive_at).toBe(emptiedAt);
    const latestR001Balance = await db
      .prepare(
        `SELECT balance FROM bank_balance_snapshots
         WHERE account_id = 'tdcc:settlement:812:000000005678:time:R001:TWD'
         ORDER BY as_of_at DESC LIMIT 1`,
      )
      .first<{ balance: number }>();
    expect(latestR001Balance?.balance).toBe(0);

    // 初始化重試時以 replaceStagedSyncWriteRecords 替換上一輪 snapshot staging，
    // 僅存在上一輪 staging 而於重試時隱藏的定存不會被 promote，但已暫存的交易仍保留。
    const retryRunId = "tdcc-init-retry-run";
    const retryFirstAt = "2027-01-04T00:00:00.000Z";
    const retrySecondAt = "2027-01-04T00:01:00.000Z";
    const retryFirstSnapshot = normalizeTdccSnapshot({
      stockPayload: {},
      fundPayload: {},
      trendPayload: null,
      asOfAt: retryFirstAt,
      bankBalancesPayload: {
        tspAccountInfos: [
          {
            bankId: "812",
            execStatue: "0000",
            tspAccount: [
              {
                accountNo: "000000001234",
                accountType: "台幣活存帳戶",
                currency: "TWD",
                balanceAmt: "100",
                isShow: true,
              },
            ],
            tspTimeAccounts: [
              {
                accountNo: "000000007777",
                receiptNo: "RETRY1",
                accountType: "",
                currency: "TWD",
                amount: "50000.0",
                valueDate: "20270104",
                maturityDate: "20280104",
                isShow: true,
              },
            ],
          },
        ],
      },
    });
    await replaceStagedSyncWriteRecords(
      db,
      retryRunId,
      ["bank_account", "bank_balance_snapshot"],
      [
        ...retryFirstSnapshot.bankAccounts.map((row) =>
          bankAccountRecord("tdcc", row, retryFirstAt),
        ),
        ...retryFirstSnapshot.bankBalanceSnapshots.map((row) =>
          bankBalanceSnapshotRecord("tdcc", row, retryFirstAt),
        ),
      ],
    );
    await stageSyncWriteRecords(db, retryRunId, [
      bankTransactionRecord(
        "tdcc",
        {
          accountId: "settlement:812:000000001234:TWD",
          sourceId: "retry-preserved-tx",
          postedDate: "2027-01-04",
          amount: 100,
          currency: "TWD",
          description: "轉入",
        },
        retryFirstAt,
      ),
    ]);
    const retrySecondSnapshot = normalizeTdccSnapshot({
      stockPayload: {},
      fundPayload: {},
      trendPayload: null,
      asOfAt: retrySecondAt,
      bankBalancesPayload: {
        tspAccountInfos: [
          {
            bankId: "812",
            execStatue: "0000",
            tspAccount: [
              {
                accountNo: "000000001234",
                accountType: "台幣活存帳戶",
                currency: "TWD",
                balanceAmt: "100",
                isShow: true,
              },
            ],
            tspTimeAccounts: [
              {
                accountNo: "000000007777",
                receiptNo: "RETRY1",
                accountType: "",
                currency: "TWD",
                amount: "50000.0",
                valueDate: "20270104",
                maturityDate: "20280104",
                isShow: false,
              },
            ],
          },
        ],
      },
    });
    await replaceStagedSyncWriteRecords(
      db,
      retryRunId,
      ["bank_account", "bank_balance_snapshot"],
      [
        ...retrySecondSnapshot.bankAccounts.map((row) =>
          bankAccountRecord("tdcc", row, retrySecondAt),
        ),
        ...retrySecondSnapshot.bankBalanceSnapshots.map((row) =>
          bankBalanceSnapshotRecord("tdcc", row, retrySecondAt),
        ),
      ],
    );
    await promoteStagedSyncWrite(db, {
      runId: retryRunId,
      entityTypes: [
        "bank_account",
        "bank_balance_snapshot",
        "bank_transaction",
      ],
    });

    const ghostAccount = await db
      .prepare(
        `SELECT id FROM bank_accounts
         WHERE source_id = 'settlement:812:000000007777:time:RETRY1:TWD'`,
      )
      .first<{ id: string }>();
    expect(ghostAccount).toBeNull();
    const preservedTx = await db
      .prepare(
        `SELECT source_id FROM bank_transactions
         WHERE source_id = 'retry-preserved-tx'`,
      )
      .first<{ source_id: string }>();
    expect(preservedTx?.source_id).toBe("retry-preserved-tx");
  });

  it("集保同帳號同幣別多筆無 receiptNo 可見定存全部保留，不互相覆蓋", () => {
    const asOfAt = "2026-12-31T07:20:56.000Z";
    const first = {
      accountNo: "000000001234",
      receiptNo: "",
      accountType: "",
      currency: "TWD",
      amount: "10000.0",
      valueDate: "20260101",
      maturityDate: "20270101",
      isShow: true,
    };
    const sameDates = {
      accountNo: "000000001234",
      receiptNo: "",
      accountType: "",
      currency: "TWD",
      amount: "20000.0",
      valueDate: "20260101",
      maturityDate: "20270101",
      isShow: true,
    };
    const differentDates = {
      accountNo: "000000001234",
      receiptNo: "",
      accountType: "",
      currency: "TWD",
      amount: "30000.0",
      valueDate: "20260301",
      maturityDate: "20270301",
      isShow: true,
    };
    const snapshot = normalizeTdccSnapshot({
      stockPayload: {},
      fundPayload: {},
      trendPayload: null,
      asOfAt,
      bankBalancesPayload: {
        tspAccountInfos: [
          {
            bankId: "812",
            execStatue: "0000",
            tspTimeAccounts: [differentDates, sameDates, first],
          },
        ],
      },
    });
    expect(
      snapshot.bankAccounts.map((row) => ({
        sourceId: row.sourceId,
        openedDate: row.openedDate,
        maturityDate: row.maturityDate,
      })),
    ).toEqual([
      {
        sourceId: "settlement:812:000000001234:time:2026-03-01:2027-03-01:TWD",
        openedDate: "2026-03-01",
        maturityDate: "2027-03-01",
      },
      {
        sourceId: "settlement:812:000000001234:time:2026-01-01:2027-01-01:TWD",
        openedDate: "2026-01-01",
        maturityDate: "2027-01-01",
      },
    ]);
    expect(snapshot.bankBalanceSnapshots.map((row) => row.balance)).toEqual([
      30000, 30000,
    ]);
    expect(
      (
        snapshot.bankAccounts[1].raw as {
          count: number;
          items: unknown[];
        }
      ).count,
    ).toBe(2);

    // 其中一筆同起訖日定存隱藏後，群組維持相同 sourceId 並反映剩餘餘額，不交換身分。
    const afterHide = normalizeTdccSnapshot({
      stockPayload: {},
      fundPayload: {},
      trendPayload: null,
      asOfAt: "2027-01-02T00:00:00.000Z",
      bankBalancesPayload: {
        tspAccountInfos: [
          {
            bankId: "812",
            execStatue: "0000",
            tspTimeAccounts: [
              differentDates,
              sameDates,
              { ...first, isShow: false },
            ],
          },
        ],
      },
    });
    expect(afterHide.bankAccounts.map((row) => row.sourceId)).toEqual([
      "settlement:812:000000001234:time:2026-03-01:2027-03-01:TWD",
      "settlement:812:000000001234:time:2026-01-01:2027-01-01:TWD",
    ]);
    expect(afterHide.bankBalanceSnapshots.map((row) => row.balance)).toEqual([
      30000, 20000,
    ]);

    // 十進位精確加總：三筆浮點敏感金額無論排列順序皆為 60001。
    const decimalA = { ...first, amount: "10000.05" };
    const decimalB = { ...first, amount: "20000.10" };
    const decimalC = { ...first, amount: "30000.85" };
    for (const ordered of [
      [decimalA, decimalB, decimalC],
      [decimalA, decimalC, decimalB],
    ]) {
      const decimalSnapshot = normalizeTdccSnapshot({
        stockPayload: {},
        fundPayload: {},
        trendPayload: null,
        asOfAt,
        bankBalancesPayload: {
          tspAccountInfos: [
            {
              bankId: "812",
              execStatue: "0000",
              tspTimeAccounts: ordered,
            },
          ],
        },
      });
      expect(
        decimalSnapshot.bankBalanceSnapshots.map((row) => row.balance),
      ).toEqual([60001]);
    }

    // 單筆空字串／純空白或同組含無效金額時：保留帳戶但不寫入 0 元快照。
    const invalidSnapshot = normalizeTdccSnapshot({
      stockPayload: {},
      fundPayload: {},
      trendPayload: null,
      asOfAt,
      bankBalancesPayload: {
        tspAccountInfos: [
          {
            bankId: "812",
            execStatue: "0000",
            tspTimeAccounts: [
              { ...first, receiptNo: "EMPTY", amount: "" },
              { ...first, receiptNo: "SPACE", amount: "   " },
              { ...first, amount: "10000.0" },
              { ...first, amount: "--" },
            ],
          },
        ],
      },
    });
    expect(invalidSnapshot.bankAccounts.map((row) => row.sourceId)).toEqual([
      "settlement:812:000000001234:time:EMPTY:TWD",
      "settlement:812:000000001234:time:SPACE:TWD",
      "settlement:812:000000001234:time:2026-01-01:2027-01-01:TWD",
    ]);
    expect(invalidSnapshot.bankBalanceSnapshots).toEqual([]);

    // 無效曆法日期（例如銀行佔位碼 00000000 或 20260230）視為無日期，不寫入假日期。
    const invalidDateSnapshot = normalizeTdccSnapshot({
      stockPayload: {},
      fundPayload: {},
      trendPayload: null,
      asOfAt,
      bankBalancesPayload: {
        tspAccountInfos: [
          {
            bankId: "812",
            execStatue: "0000",
            tspTimeAccounts: [
              {
                ...first,
                valueDate: "00000000",
                maturityDate: "20260230",
              },
            ],
          },
        ],
      },
    });
    expect(invalidDateSnapshot.bankAccounts).toMatchObject([
      {
        sourceId: "settlement:812:000000001234:time:-:-:TWD",
      },
    ]);
    expect(invalidDateSnapshot.bankAccounts[0].openedDate).toBeUndefined();
    expect(invalidDateSnapshot.bankAccounts[0].maturityDate).toBeUndefined();
  });

  it("migration 0085 將玉山多卡實體卡帳戶收斂至共用主帳戶、補上 card_last4，負債完整且重同步零重複", async () => {
    const runMigration0085 = async () => {
      const sql = readFileSync(
        resolve(
          process.cwd(),
          "migrations/0085_consolidate_esun_credit_account.sql",
        ),
        "utf8",
      );
      const statements = unstable_splitSqlQuery(sql)
        .map((statement) => statement.trim())
        .filter((statement) => statement.length > 0)
        .map((statement) => db.prepare(statement));
      await db.batch(statements);
    };

    const mainAccount = "credit:esun:main";
    const cardA = "credit:esun:1234";
    const cardB = "credit:esun:5678";
    const txA1 = bankTransactionRecord(
      "esun",
      {
        accountId: cardA,
        sourceId:
          "2026-10-05T00:00:00.000Z:credit:esun:1234:付款通道:252:TWD:1",
        authorizedAt: "2026-10-05T09:15:00+08:00",
        status: "pending",
        amount: -252,
        currency: "TWD",
        description: "付款通道",
        raw: { esunFeed: "realtime" },
      },
      now,
    );
    const txAPosted = bankTransactionRecord(
      "esun",
      {
        accountId: cardA,
        sourceId: "2026-10-05T00:00:00.000Z:credit:esun:1234:特店甲:252:TWD:1",
        authorizedAt: "2026-10-05",
        postedDate: "2026-10-06T00:00:00.000Z",
        status: "posted",
        amount: -252,
        currency: "TWD",
        description: "特店甲",
        raw: { esunFeed: "history" },
      },
      now,
    );
    const txBPending = bankTransactionRecord(
      "esun",
      {
        accountId: cardB,
        sourceId: "2026-10-08T00:00:00.000Z:credit:esun:5678:通道乙:480:TWD:1",
        authorizedAt: "2026-10-08T12:00:00+08:00",
        status: "pending",
        amount: -480,
        currency: "TWD",
        description: "通道乙",
        raw: { esunFeed: "realtime" },
      },
      now,
    );
    const txMainDuplicate = bankTransactionRecord(
      "esun",
      {
        accountId: mainAccount,
        sourceId:
          "2026-10-02T00:00:00.000Z:credit:esun:main:共用項目:100:TWD:1",
        authorizedAt: "2026-10-02",
        postedDate: "2026-10-03T00:00:00.000Z",
        status: "posted",
        amount: -100,
        currency: "TWD",
        description: "共用項目",
        raw: { esunFeed: "history" },
      },
      now,
    );
    const txLegacyDuplicateOnCardA = bankTransactionRecord(
      "esun",
      {
        accountId: cardA,
        sourceId:
          "2026-10-02T00:00:00.000Z:credit:esun:main:共用項目:100:TWD:1",
        authorizedAt: "2026-10-02",
        postedDate: "2026-10-03T00:00:00.000Z",
        status: "posted",
        amount: -100,
        currency: "TWD",
        description: "共用項目",
        raw: { esunFeed: "history" },
      },
      now,
    );

    await persistStagedSyncWrite(db, {
      records: [
        bankAccountRecord(
          "esun",
          {
            sourceId: mainAccount,
            institutionName: "玉山銀行",
            accountName: "玉山信用卡",
            accountType: "credit",
            currency: "TWD",
          },
          now,
        ),
        bankAccountRecord(
          "esun",
          {
            sourceId: cardA,
            institutionName: "玉山銀行",
            accountName: "玉山信用卡 1234",
            accountType: "credit",
            currency: "TWD",
          },
          now,
        ),
        bankAccountRecord(
          "esun",
          {
            sourceId: cardB,
            institutionName: "玉山銀行",
            accountName: "玉山信用卡 5678",
            accountType: "credit",
            currency: "TWD",
          },
          now,
        ),
        bankBalanceSnapshotRecord(
          "esun",
          {
            accountId: mainAccount,
            sourceId: `${mainAccount}:2026-10-10T00:00:00Z`,
            balance: -15000,
            statementBalance: 12000,
            currency: "TWD",
            asOfAt: "2026-10-10T00:00:00Z",
          },
          now,
        ),
        creditCardBillRecord(
          "esun",
          {
            accountId: mainAccount,
            sourceId: `${mainAccount}:bill:2026-10`,
            billingPeriod: "2026-10",
            statementAmount: 12000,
            currency: "TWD",
          },
          now,
        ),
        creditCardBillRecord(
          "esun",
          {
            accountId: cardA,
            sourceId: `${cardA}:bill:2026-10`,
            billingPeriod: "2026-10",
            statementAmount: 12000,
            isPaid: true,
            paymentDueDate: "2026-10-25",
            currency: "TWD",
          },
          now,
        ),
        txA1,
        txAPosted,
        txBPending,
        txMainDuplicate,
        txLegacyDuplicateOnCardA,
      ],
    });
    // 模擬既有已配對授權與使用者偏好／分類／發票連結。
    await db.batch([
      db
        .prepare(
          "UPDATE bank_transactions SET matched_transaction_id = ? WHERE id = ?",
        )
        .bind(txAPosted.recordKey, txA1.recordKey),
      db
        .prepare(
          "INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, note, created_at, updated_at) VALUES (?, 1, '保留備註', 't', 't')",
        )
        .bind(txLegacyDuplicateOnCardA.recordKey),
      db
        .prepare(
          "INSERT INTO classification_overrides VALUES ('esun-mig-cat', 'bank_transaction', ?, 'food', 't', 't')",
        )
        .bind(txLegacyDuplicateOnCardA.recordKey),
      db.prepare(
        "INSERT INTO invoices (id, connector_id, source_id, invoice_date, amount, created_at, updated_at) VALUES ('esun-mig-inv', 'einvoice', 'esun-mig-inv', '2026-10-02', 100, 't', 't')",
      ),
      db
        .prepare(
          "INSERT INTO invoice_transaction_preferences VALUES ('esun-mig-inv', ?, 'linked', 't', 't')",
        )
        .bind(txLegacyDuplicateOnCardA.recordKey),
    ]);

    // 遷移前：因為實體卡無餘額快照，負債快照判為不完整。
    expect(
      (await calculateCurrentFinancialSnapshot(db)).debtBalancesComplete,
    ).toBe(false);

    await runMigration0085();

    // 遷移後：只剩共用主帳戶，負債完整性恢復為 true，帳單缺欄與已繳狀態完整保留。
    const accounts = await listBankAccounts(db);
    expect(accounts).toMatchObject([
      {
        id: "esun:credit:esun:main",
        sourceId: "credit:esun:main",
        accountName: "玉山信用卡",
        balance: -15000,
      },
    ]);
    expect(await calculateCurrentFinancialSnapshot(db)).toMatchObject({
      debtBalancesComplete: true,
      creditCardDebtTwd: 15000,
    });
    expect(
      await db
        .prepare(
          "SELECT account_id, billing_period, is_paid, payment_due_date FROM credit_card_bills WHERE connector_id = 'esun'",
        )
        .all(),
    ).toMatchObject({
      results: [
        {
          account_id: "esun:credit:esun:main",
          billing_period: "2026-10",
          is_paid: 1,
          payment_due_date: "2026-10-25",
        },
      ],
    });

    // 重複交易的使用者設定全數移轉至保留列，原卡交易補齊 card_last4 並在顯示層標示末四碼。
    const page = await getBankPage(db, 20);
    expect(
      page.transactions
        .map((tx) => tx.accountName ?? "")
        .sort((left, right) => left.localeCompare(right)),
    ).toEqual(["玉山信用卡 · 1234", "玉山信用卡 · 1234", "玉山信用卡 · 5678"]);
    expect(
      await db
        .prepare(
          "SELECT excluded_from_calculation, note FROM bank_transaction_preferences WHERE transaction_id = ?",
        )
        .bind(txMainDuplicate.recordKey)
        .first(),
    ).toEqual({ excluded_from_calculation: 1, note: "保留備註" });
    expect(
      await db
        .prepare(
          "SELECT category_id FROM classification_overrides WHERE target_id = ?",
        )
        .bind(txMainDuplicate.recordKey)
        .first("category_id"),
    ).toBe("food");
    expect(
      await db
        .prepare(
          "SELECT transaction_id FROM invoice_transaction_preferences WHERE invoice_id = 'esun-mig-inv'",
        )
        .first("transaction_id"),
    ).toBe(txMainDuplicate.recordKey);

    // 遷移後以共用主帳戶重同步舊交易：即使直接明細排在前面、重導向的已入帳授權排在後面，
    // 仍保留正式明細店名「特店甲」，新增筆數為 0，已隱藏授權不復活，新入帳仍可對上舊卡 5678 的授權且不會誤配給不同卡號。
    const resyncRecords = [
      bankTransactionRecord(
        "esun",
        {
          accountId: mainAccount,
          sourceId:
            "2026-10-05T00:00:00.000Z:credit:esun:1234:特店甲:252:TWD:1",
          authorizedAt: "2026-10-05",
          postedDate: "2026-10-06T00:00:00.000Z",
          status: "posted",
          amount: -252,
          currency: "TWD",
          description: "特店甲",
          cardLast4: "1234",
          raw: { esunFeed: "history" },
        },
        now,
      ),
      bankTransactionRecord(
        "esun",
        {
          accountId: mainAccount,
          sourceId:
            "2026-10-05T00:00:00.000Z:credit:esun:1234:付款通道:252:TWD:1",
          authorizedAt: "2026-10-05T09:15:00+08:00",
          postedDate: "2026-10-06T00:00:00.000Z",
          status: "posted",
          amount: -252,
          currency: "TWD",
          description: "付款通道",
          cardLast4: "1234",
          raw: { esunFeed: "realtime" },
        },
        now,
      ),
      bankTransactionRecord(
        "esun",
        {
          accountId: mainAccount,
          sourceId:
            "2026-10-08T00:00:00.000Z:credit:esun:5678:特店乙:480:TWD:1",
          authorizedAt: "2026-10-08",
          postedDate: "2026-10-09T00:00:00.000Z",
          status: "posted",
          amount: -480,
          currency: "TWD",
          description: "特店乙",
          cardLast4: "5678",
          raw: { esunFeed: "history" },
        },
        now,
      ),
      // 同日同額但屬於不同卡號 1234 的未配對授權，不應與 5678 的明細配對。
      bankTransactionRecord(
        "esun",
        {
          accountId: mainAccount,
          sourceId:
            "2026-10-08T00:00:00.000Z:credit:esun:1234:通道甲:480:TWD:1",
          authorizedAt: "2026-10-08T12:05:00+08:00",
          status: "pending",
          amount: -480,
          currency: "TWD",
          description: "通道甲",
          cardLast4: "1234",
          raw: { esunFeed: "realtime" },
        },
        now,
      ),
    ];
    const resyncResult = await persistStagedSyncWrite(
      db,
      await prepareEsunAuthorizationWrite(db, resyncRecords),
    );
    // 只有兩筆真正的新交易（特店乙與通道甲）；原本兩筆 1234 舊交易不算新增。
    expect(resyncResult.bankTransactions).toBe(2);
    const visibleAfterResync = await listBankTransactions(db, 20);
    expect(visibleAfterResync).toHaveLength(4);
    expect(
      visibleAfterResync.find((tx) => tx.id === txAPosted.recordKey),
    ).toMatchObject({
      description: "特店甲",
      cardLast4: "1234",
    });
    expect(
      visibleAfterResync.find((tx) => tx.description === "特店乙"),
    ).toMatchObject({
      authorizedAt: "2026-10-08T12:00:00+08:00",
      cardLast4: "5678",
    });
    expect(
      visibleAfterResync.find((tx) => tx.description === "通道甲"),
    ).toMatchObject({
      status: "pending",
      cardLast4: "1234",
    });
    expect(
      (await db.prepare("PRAGMA foreign_key_check").all()).results,
    ).toEqual([]);
  });

  it("migration 0085 亦會收斂既有玉山單卡帳戶並移轉手動扣款設定，無信用卡時不建立主帳戶", async () => {
    const runMigration0085 = async () => {
      const sql = readFileSync(
        resolve(
          process.cwd(),
          "migrations/0085_consolidate_esun_credit_account.sql",
        ),
        "utf8",
      );
      const statements = unstable_splitSqlQuery(sql)
        .map((statement) => statement.trim())
        .filter((statement) => statement.length > 0)
        .map((statement) => db.prepare(statement));
      await db.batch(statements);
    };

    // 只有玉山存款、無玉山信用卡時，不建立 credit:esun:main。
    await persistStagedSyncWrite(db, {
      records: [
        bankAccountRecord(
          "esun",
          {
            sourceId: "bank:esun:0000123456789",
            institutionName: "玉山銀行",
            accountName: "玉山臺幣帳戶",
            accountType: "savings",
            currency: "TWD",
          },
          now,
        ),
      ],
    });
    await runMigration0085();
    expect(
      (await listBankAccounts(db)).filter((a) => a.accountType === "credit"),
    ).toEqual([]);

    // 單卡使用者（無 main 帳戶）含手動扣款帳戶設定。
    const singleCard = "credit:esun:4321";
    await persistStagedSyncWrite(db, {
      records: [
        bankAccountRecord(
          "esun",
          {
            sourceId: singleCard,
            institutionName: "玉山銀行",
            accountName: "玉山信用卡 4321",
            accountType: "credit",
            currency: "TWD",
          },
          now,
        ),
        bankBalanceSnapshotRecord(
          "esun",
          {
            accountId: singleCard,
            sourceId: `${singleCard}:2026-10-10T00:00:00Z`,
            balance: -3200,
            currency: "TWD",
            asOfAt: "2026-10-10T00:00:00Z",
          },
          now,
        ),
        creditCardBillRecord(
          "esun",
          {
            accountId: singleCard,
            sourceId: `${singleCard}:bill:2026-10`,
            billingPeriod: "2026-10",
            statementAmount: 3200,
            currency: "TWD",
          },
          now,
        ),
        bankTransactionRecord(
          "esun",
          {
            accountId: singleCard,
            sourceId:
              "2026-10-05T00:00:00.000Z:credit:esun:4321:超商:150:TWD:1",
            authorizedAt: "2026-10-05",
            postedDate: "2026-10-06T00:00:00.000Z",
            status: "posted",
            amount: -150,
            currency: "TWD",
            description: "超商",
            raw: { esunFeed: "history" },
          },
          now,
        ),
      ],
    });
    await setPaymentAccount(
      db,
      `esun:${singleCard}`,
      "esun:bank:esun:0000123456789",
    );

    await runMigration0085();

    const cards = (await getBankAccounts(db)).filter(
      (account) => account.accountType === "credit",
    );
    expect(cards).toMatchObject([
      {
        id: "esun:credit:esun:main",
        accountName: "玉山信用卡",
        balance: -3200,
        paymentAccountId: "esun:bank:esun:0000123456789",
        paymentAccountSource: "manual",
      },
    ]);
    expect(await listBankTransactions(db, 20)).toMatchObject([
      {
        accountId: "esun:credit:esun:main",
        cardLast4: "4321",
        description: "超商",
      },
    ]);
    expect(
      (await db.prepare("PRAGMA foreign_key_check").all()).results,
    ).toEqual([]);
  });

  it("玉山單卡無卡號授權可退回唯一實體卡配對（不填 card_last4），多卡時不誤配；切換期間舊版重建的實體卡帳戶與重複帳單／配對亦正確收斂", async () => {
    const mainAccount = "credit:esun:main";
    const cardAccount = bankAccountRecord(
      "esun",
      {
        sourceId: mainAccount,
        institutionName: "玉山銀行",
        accountName: "玉山信用卡",
        accountType: "credit",
        currency: "TWD",
      },
      now,
    );
    // 單卡：授權缺 cardNo、入帳明細有 1234 -> 應可配對，但不替缺卡號授權補寫 card_last4。
    const singleNoCardAuth = bankTransactionRecord(
      "esun",
      {
        accountId: mainAccount,
        sourceId:
          "2026-10-12T00:00:00.000Z:credit:esun:main:無卡號通道:320:TWD:1",
        authorizedAt: "2026-10-12T10:30:00+08:00",
        status: "pending",
        amount: -320,
        currency: "TWD",
        description: "無卡號通道",
        raw: { esunFeed: "realtime" },
      },
      now,
    );
    const singlePosted = bankTransactionRecord(
      "esun",
      {
        accountId: mainAccount,
        sourceId:
          "2026-10-12T00:00:00.000Z:credit:esun:1234:正式特店:320:TWD:1",
        authorizedAt: "2026-10-12",
        postedDate: "2026-10-13T00:00:00.000Z",
        status: "posted",
        amount: -320,
        currency: "TWD",
        description: "正式特店",
        cardLast4: "1234",
        raw: { esunFeed: "history" },
      },
      now,
    );
    await persistStagedSyncWrite(
      db,
      await prepareEsunAuthorizationWrite(db, [
        cardAccount,
        singleNoCardAuth,
        singlePosted,
      ]),
    );
    expect(await listBankTransactions(db, 20)).toMatchObject([
      {
        id: singlePosted.recordKey,
        authorizedAt: "2026-10-12T10:30:00+08:00",
        cardLast4: "1234",
      },
    ]);
    expect(
      await db
        .prepare("SELECT card_last4 FROM bank_transactions WHERE id = ?")
        .bind(singleNoCardAuth.recordKey)
        .first("card_last4"),
    ).toBeNull();

    // 加入第二張卡 5678 後，新的無卡號授權因卡別有歧義不可誤配。
    const multiNoCardAuth = bankTransactionRecord(
      "esun",
      {
        accountId: mainAccount,
        sourceId:
          "2026-10-14T00:00:00.000Z:credit:esun:main:多卡無卡號:600:TWD:1",
        authorizedAt: "2026-10-14T11:00:00+08:00",
        status: "pending",
        amount: -600,
        currency: "TWD",
        description: "多卡無卡號",
        raw: { esunFeed: "realtime" },
      },
      now,
    );
    const cardBPosted = bankTransactionRecord(
      "esun",
      {
        accountId: mainAccount,
        sourceId: "2026-10-14T00:00:00.000Z:credit:esun:5678:特店丙:600:TWD:1",
        authorizedAt: "2026-10-14",
        postedDate: "2026-10-15T00:00:00.000Z",
        status: "posted",
        amount: -600,
        currency: "TWD",
        description: "特店丙",
        cardLast4: "5678",
        raw: { esunFeed: "history" },
      },
      now,
    );
    await persistStagedSyncWrite(
      db,
      await prepareEsunAuthorizationWrite(db, [multiNoCardAuth, cardBPosted]),
    );
    expect(
      await db
        .prepare(
          "SELECT matched_transaction_id FROM bank_transactions WHERE id = ?",
        )
        .bind(multiNoCardAuth.recordKey)
        .first("matched_transaction_id"),
    ).toBeNull();

    // 模擬部署切換期間舊版 Worker 重建實體卡帳戶、快照、換卡重複帳單（無主帳戶帳單）與同 source_id 已配對授權。
    const legacyCardA = "credit:esun:1234";
    const legacyCardB = "credit:esun:5678";
    const legacyAuthOnCardA = bankTransactionRecord(
      "esun",
      {
        accountId: legacyCardA,
        sourceId:
          "2026-10-14T00:00:00.000Z:credit:esun:main:多卡無卡號:600:TWD:1",
        authorizedAt: "2026-10-14T11:00:00+08:00",
        status: "pending",
        amount: -600,
        currency: "TWD",
        description: "多卡無卡號",
        raw: { esunFeed: "realtime" },
      },
      now,
    );
    await persistStagedSyncWrite(db, {
      records: [
        bankAccountRecord(
          "esun",
          {
            sourceId: legacyCardA,
            institutionName: "玉山銀行",
            accountName: "玉山信用卡 1234",
            accountType: "credit",
            currency: "TWD",
          },
          "2026-10-15T00:00:00Z",
        ),
        bankAccountRecord(
          "esun",
          {
            sourceId: legacyCardB,
            institutionName: "玉山銀行",
            accountName: "玉山信用卡 5678",
            accountType: "credit",
            currency: "TWD",
          },
          "2026-10-16T00:00:00Z",
        ),
        bankBalanceSnapshotRecord(
          "esun",
          {
            accountId: legacyCardA,
            sourceId: `${legacyCardA}:2026-10-15T00:00:00Z`,
            balance: -8000,
            currency: "TWD",
            asOfAt: "2026-10-15T00:00:00Z",
          },
          "2026-10-15T00:00:00Z",
        ),
        // 換卡前後兩張實體卡皆有 2026-09 帳單（無主帳戶帳單）：舊卡已繳 100，新卡較晚但兩欄為 NULL。
        creditCardBillRecord(
          "esun",
          {
            accountId: legacyCardA,
            sourceId: `${legacyCardA}:bill:2026-09`,
            billingPeriod: "2026-09",
            statementAmount: 100,
            isPaid: true,
            currency: "TWD",
          },
          "2026-10-15T00:00:00Z",
        ),
        creditCardBillRecord(
          "esun",
          {
            accountId: legacyCardB,
            sourceId: `${legacyCardB}:bill:2026-09`,
            billingPeriod: "2026-09",
            currency: "TWD",
          },
          "2026-10-16T00:00:00Z",
        ),
        legacyAuthOnCardA,
      ],
    });
    // 讓實體卡上的重複授權已配對到 cardBPosted（主帳戶上的同 source_id 授權尚未配對）。
    await db
      .prepare(
        "UPDATE bank_transactions SET matched_transaction_id = ? WHERE id = ?",
      )
      .bind(cardBPosted.recordKey, legacyAuthOnCardA.recordKey)
      .run();

    // 下一次新版玉山同步寫入主帳戶快照並執行 reconcileEsunCreditAccountStatements。
    await persistStagedSyncWrite(db, {
      records: [
        cardAccount,
        bankBalanceSnapshotRecord(
          "esun",
          {
            accountId: mainAccount,
            sourceId: `${mainAccount}:2026-10-17T00:00:00Z`,
            balance: -9000,
            currency: "TWD",
            asOfAt: "2026-10-17T00:00:00Z",
          },
          "2026-10-17T00:00:00Z",
        ),
      ],
      afterPromoteStatements: reconcileEsunCreditAccountStatements(db),
    });

    // 只剩單一共用帳戶與單份負債（-9000），無重複計算。
    expect(await listBankAccounts(db)).toMatchObject([
      { id: "esun:credit:esun:main", balance: -9000 },
    ]);
    expect(await calculateCurrentFinancialSnapshot(db)).toMatchObject({
      debtBalancesComplete: true,
      creditCardDebtTwd: 9000,
    });
    // 無主帳戶帳單時，兩張實體卡合併後保留舊卡的 100 元與已繳狀態。
    expect(
      await db
        .prepare(
          "SELECT account_id, billing_period, statement_amount, is_paid FROM credit_card_bills WHERE connector_id = 'esun'",
        )
        .all(),
    ).toMatchObject({
      results: [
        {
          account_id: "esun:credit:esun:main",
          billing_period: "2026-09",
          statement_amount: 100,
          is_paid: 1,
        },
      ],
    });
    // 合併優先保留已建立配對的授權列並移入共用主帳戶，保留 card_last4 與 matched_transaction_id，移除未配對重複列。
    expect(
      await db
        .prepare(
          "SELECT account_id, card_last4, matched_transaction_id FROM bank_transactions WHERE connector_id = 'esun' AND source_id = ?",
        )
        .bind("2026-10-14T00:00:00.000Z:credit:esun:main:多卡無卡號:600:TWD:1")
        .all(),
    ).toMatchObject({
      results: [
        {
          account_id: "esun:credit:esun:main",
          card_last4: "1234",
          matched_transaction_id: cardBPosted.recordKey,
        },
      ],
    });
    expect(
      (await db.prepare("PRAGMA foreign_key_check").all()).results,
    ).toEqual([]);
  });

  it.each(["授權碼優先", "無授權碼", "授權碼不同"])(
    "中信%s，保留原授權 ID，重送及新同額消費不重新分配既有配對",
    async (scenario) => {
      const sourceId = "credit:ctbc:main";
      const card = bankAccountRecord(
        "ctbc",
        { sourceId, accountType: "credit", currency: "TWD" },
        now,
      );
      const make = (
        name: string,
        status: "pending" | "posted",
        authorizationHash?: string,
      ) =>
        bankTransactionRecord(
          "ctbc",
          {
            accountId: sourceId,
            sourceId: `ctbc:card:tx:${name}:1`,
            authorizedAt:
              status === "pending" ? "2026-10-05T09:00:00+08:00" : "2026-10-05",
            postedDate: status === "posted" ? "2026-10-06" : undefined,
            status,
            amount: -252,
            currency: "TWD",
            description: name,
            // Authorizations stored before card columns existed have no card.
            ...(status === "posted"
              ? { cardLast4: "1234", cardName: "合成卡" }
              : {}),
            raw: { cardLast4: "1234", authorizationHash },
          },
          now,
        );
      const a = make(
        "auth1",
        "pending",
        scenario === "授權碼不同" ? "A" : undefined,
      );
      const b = make(
        "auth2",
        "pending",
        scenario === "無授權碼" ? undefined : "B",
      );
      const p = make(
        "posted1",
        "posted",
        scenario === "無授權碼" ? undefined : "B",
      );
      const q = make(
        "posted2",
        "posted",
        scenario === "授權碼不同" ? "C" : undefined,
      );
      await persistStagedSyncWrite(db, { records: [card, a, b, p, q] });
      await db.batch([
        db
          .prepare(
            "INSERT INTO classification_overrides VALUES ('ctbc-category', 'bank_transaction', ?, 'food', 't', 't')",
          )
          .bind(p.recordKey),
        db
          .prepare(
            "INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, created_at, updated_at) VALUES (?, 1, 't', 't')",
          )
          .bind(p.recordKey),
        db
          .prepare(
            "UPDATE bank_transaction_preferences SET note = '房租' WHERE transaction_id = ?",
          )
          .bind(p.recordKey),
        db.prepare(
          "INSERT INTO invoices (id, connector_id, source_id, invoice_date, amount, created_at, updated_at) VALUES ('ctbc-invoice', 'einvoice', 'ctbc-invoice', '2026-10-05', 252, 't', 't')",
        ),
        db
          .prepare(
            "INSERT INTO invoice_transaction_preferences VALUES ('ctbc-invoice', ?, 'linked', 't', 't')",
          )
          .bind(p.recordKey),
      ]);
      const write = async (records: SyncWriteRecord[]) =>
        persistStagedSyncWrite(
          db,
          await prepareCtbcAuthorizationWrite(db, records),
        );
      await write([q, p]);
      const target = scenario === "無授權碼" ? a.recordKey : b.recordKey;
      expect(
        await db
          .prepare(
            "SELECT description, status, card_last4, card_name FROM bank_transactions WHERE id = ?",
          )
          .bind(target)
          .first(),
      ).toEqual({
        description: "posted1",
        status: "posted",
        card_last4: "1234",
        card_name: "合成卡",
      });
      expect(
        await db
          .prepare(
            "SELECT category_id FROM classification_overrides WHERE target_id = ?",
          )
          .bind(target)
          .first("category_id"),
      ).toBe("food");
      expect(
        await db
          .prepare(
            "SELECT transaction_id FROM invoice_transaction_preferences WHERE invoice_id = 'ctbc-invoice'",
          )
          .first("transaction_id"),
      ).toBe(target);
      expect(
        (
          await db
            .prepare(
              "SELECT transaction_id, note FROM bank_transaction_preferences WHERE note IS NOT NULL",
            )
            .all()
        ).results,
      ).toEqual([{ transaction_id: target, note: "房租" }]);
      expect(await listBankTransactions(db, 20)).toHaveLength(
        scenario === "授權碼不同" ? 3 : 2,
      );
      for (const records of [
        [p, q],
        [a, b],
        [p, q],
      ])
        await write(records);
      expect(await listBankTransactions(db, 20)).toHaveLength(
        scenario === "授權碼不同" ? 3 : 2,
      );
      await write([make("new-purchase", "posted")]);
      expect(await listBankTransactions(db, 20)).toHaveLength(3);
      expect(
        (await db.prepare("PRAGMA foreign_key_check").all()).results,
      ).toEqual([]);
    },
  );

  it.each(["結帳後首次回傳", "已留下重複列", "帳單缺消費日"])(
    "中信無授權碼明細由未出帳改為帳單回傳（%s）時合併為原列，仍在回傳的同額明細不合併",
    async (scenario) => {
      const sourceId = "credit:ctbc:main";
      const card = bankAccountRecord(
        "ctbc",
        { sourceId, accountType: "credit", currency: "TWD" },
        now,
      );
      const make = (
        identity: string,
        description = "電子支付繳",
        cardLast4 = "1234",
      ) =>
        bankTransactionRecord(
          "ctbc",
          {
            accountId: sourceId,
            sourceId: `ctbc:card:tx:${identity}:1`,
            authorizedAt:
              scenario === "帳單缺消費日" && identity === "statement"
                ? undefined
                : "2026-10-05",
            postedDate: "2026-10-05",
            status: "posted",
            amount: 3320,
            currency: "TWD",
            description,
            raw: { cardLast4 },
          },
          now,
        );
      const unbilled = make("unbilled");
      const statement = make("statement");
      const write = async (records: SyncWriteRecord[]) =>
        persistStagedSyncWrite(
          db,
          await prepareCtbcAuthorizationWrite(db, records),
        );
      await write([card, unbilled]);
      await db
        .prepare(
          "INSERT INTO classification_overrides VALUES ('ctbc-payment', 'bank_transaction', ?, 'food', 't', 't')",
        )
        .bind(unbilled.recordKey)
        .run();
      if (scenario === "已留下重複列")
        await persistStagedSyncWrite(db, { records: [statement] });
      for (let sync = 0; sync < 2; sync++) {
        await write([statement]);
        expect(
          (
            await db
              .prepare(
                "SELECT id, amount, status FROM bank_transactions WHERE connector_id = 'ctbc'",
              )
              .all()
          ).results,
        ).toEqual([{ id: unbilled.recordKey, amount: 3320, status: "posted" }]);
      }
      expect(
        await db
          .prepare(
            "SELECT target_id FROM classification_overrides WHERE id = 'ctbc-payment'",
          )
          .first("target_id"),
      ).toBe(unbilled.recordKey);
      // A second identical payment still returned by the unbilled feed is a
      // separate transaction, and a different description never merges.
      const second = make("unbilled-second");
      await write([statement, second]);
      await write([statement, second, make("fee", "年費")]);
      expect(await listBankTransactions(db, 20)).toHaveLength(3);
      // Counterparts are found by card, not by position in the response.
      const cards = ["1111", "2222"];
      await write(cards.map((card) => make(`old-${card}`, "循環利息", card)));
      await write(
        [...cards]
          .reverse()
          .map((card) => make(`new-${card}`, "循環利息", card)),
      );
      expect(
        (
          await db
            .prepare(
              "SELECT id FROM bank_transactions WHERE description = '循環利息' ORDER BY json_extract(raw_payload, '$.cardLast4')",
            )
            .all()
        ).results,
      ).toEqual(
        cards.map((card) => ({
          id: make(`old-${card}`, "循環利息", card).recordKey,
        })),
      );
      // A row that could also belong to a returned row outside the group is
      // not merged by count alone.
      await write(
        ["3333", ""].map((card) => make(`a-${card}`, "手續費", card)),
      );
      await write(
        ["3333", "3333", "4444"].map((card, index) =>
          make(`b-${index}`, "手續費", card),
        ),
      );
      expect(
        await db
          .prepare(
            "SELECT COUNT(*) AS count FROM bank_transactions WHERE description = '手續費'",
          )
          .first("count"),
      ).toBe(5);
      expect(
        (await db.prepare("PRAGMA foreign_key_check").all()).results,
      ).toEqual([]);
    },
  );

  it("將來銀行 tradeID 重新編號不新增交易，舊識別留下的重複列併回並保留設定與時間", async () => {
    const trade = (
      tradeID: number,
      time: string,
      amount: number,
      tradeChannel = "PXPAY-P",
    ) => ({
      tradeID,
      tradeAmount: amount,
      tradeDateTime: time,
      tradeChannel,
      detail: { summary: "儲值付款" },
    });
    const parse = (...months: unknown[][]) =>
      parseNextbankMainAccount(
        {
          mainAccount: {
            accountId: "00012345672730",
            workingBalance: 5000,
            availableBalance: 5000,
          },
        },
        months.map((trades) => ({ trades })),
        new Date("2026-11-13T08:00:00+08:00"),
      );
    const write = async (data: ReturnType<typeof parse>) => {
      const prepared = await prepareNextbankTransactionWrite(db, [
        ...data.bankAccounts.map((account) =>
          bankAccountRecord("nextbank", account, now),
        ),
        ...data.bankTransactions.map((transaction) =>
          bankTransactionRecord("nextbank", transaction, now),
        ),
      ]);
      await persistStagedSyncWrite(db, prepared);
    };
    const rows = async () =>
      (
        await db
          .prepare(
            "SELECT id, authorized_at, amount, status FROM bank_transactions WHERE connector_id = 'nextbank' ORDER BY authorized_at, amount",
          )
          .all<{ id: string; authorized_at: string; amount: number }>()
      ).results;
    // Rows written by the tradeID-based identity: one trade stored three
    // times, the first while it was still an authorization with a time.
    const first = parse([trade(1, "2026-11-03 13:56:31", -916)]);
    const account = first.bankAccounts[0]!;
    const legacy = (identity: string, authorizedAt: string, date: string) =>
      bankTransactionRecord(
        "nextbank",
        {
          accountId: account.sourceId,
          sourceId: `nextbank:tx:${identity}`,
          authorizedAt,
          postedDate: authorizedAt.slice(0, 10),
          amount: -916,
          currency: "TWD",
          status: "posted",
        },
        date,
      );
    const original = legacy(
      "legacy'1",
      "2026-11-03T13:56:31+08:00",
      "2026-11-04T08:00:00+08:00",
    );
    const outside = legacy(
      "legacy-old",
      "2026-07-03",
      "2026-07-04T08:00:00+08:00",
    );
    await persistStagedSyncWrite(db, {
      records: [
        bankAccountRecord("nextbank", account, now),
        original,
        legacy("legacy-2", "2026-11-03", "2026-11-10T08:00:00+08:00"),
        legacy("legacy-3", "2026-11-03", "2026-11-11T08:00:00+08:00"),
        outside,
      ],
    });
    await db
      .prepare(
        "INSERT INTO classification_overrides VALUES ('nextbank-category', 'bank_transaction', ?, 'food', 't', 't')",
      )
      .bind(original.recordKey)
      .run();
    // The posted trade now arrives date-only.
    await write(parse([trade(1, "2026-11-03", -916)]));
    const merged = await rows();
    expect(merged.map((row) => [row.authorized_at, row.amount])).toEqual([
      ["2026-07-03", -916],
      ["2026-11-03T13:56:31+08:00", -916],
    ]);
    expect(merged[0]!.id).toBe(outside.recordKey);
    expect(
      await db
        .prepare(
          "SELECT target_id FROM classification_overrides WHERE category_id = 'food'",
        )
        .first("target_id"),
    ).toBe(merged[1]!.id);
    // Newer trades renumber the earlier one; a same-day same-amount trade is
    // still a second transaction.
    for (let sync = 0; sync < 2; sync++)
      await write(
        parse([
          trade(1, "2026-11-09 21:35:17", -27),
          trade(2, "2026-11-09 13:05:30", -916),
          trade(3, "2026-11-09 13:05:12", 2000, "TRANSFERIN"),
          trade(4, "2026-11-03 18:00:00", -916),
          trade(5, "2026-11-03", -916),
          // The same listing repeated in the responses is one transaction.
          trade(5, "2026-11-03 13:56:31", -916, "UNBILLED"),
        ]),
      );
    expect(
      parse([
        trade(5, "2026-11-03", -916),
        trade(5, "2026-11-03 13:56:31", -916, "UNBILLED"),
      ]).bankTransactions,
    ).toMatchObject([
      { status: "posted", authorizedAt: "2026-11-03T13:56:31+08:00" },
    ]);
    const final = await rows();
    expect(final).toHaveLength(6);
    expect(final.find((row) => row.id === merged[1]!.id)).toMatchObject({
      authorized_at: "2026-11-03T13:56:31+08:00",
    });
    expect(
      (await db.prepare("PRAGMA foreign_key_check").all()).results,
    ).toEqual([]);
  });

  it("中信兩端都已連結發票時保留原交易與決定，不刪除衝突；配對準備後才新增的衝突使 batch 回滾", async () => {
    const sourceId = "credit:ctbc:main";
    const card = bankAccountRecord(
      "ctbc",
      { sourceId, accountType: "credit", currency: "TWD" },
      now,
    );
    const make = (status: "pending" | "posted") =>
      bankTransactionRecord(
        "ctbc",
        {
          accountId: sourceId,
          sourceId: `ctbc:card:tx:${status}:1`,
          status,
          authorizedAt:
            status === "pending" ? "2026-10-05T09:00:00+08:00" : "2026-10-05",
          amount: -252,
          currency: "TWD",
          raw: { cardLast4: "1234", authorizationHash: "same" },
        },
        now,
      );
    const pending = make("pending"),
      posted = make("posted");
    await persistStagedSyncWrite(db, { records: [card, pending, posted] });
    const prepared = await prepareCtbcAuthorizationWrite(db, [posted]);
    await db.batch(
      [pending, posted].flatMap((record, index) => [
        db
          .prepare(
            "INSERT INTO invoices (id, connector_id, source_id, invoice_date, amount, created_at, updated_at) VALUES (?, 'einvoice', ?, '2026-10-05', 252, 't', 't')",
          )
          .bind(`invoice${index}`, `invoice${index}`),
        db
          .prepare(
            "INSERT INTO invoice_transaction_preferences VALUES (?, ?, 'linked', 't', 't')",
          )
          .bind(`invoice${index}`, record.recordKey),
      ]),
    );
    await expect(persistStagedSyncWrite(db, prepared)).rejects.toThrow();
    await persistStagedSyncWrite(
      db,
      await prepareCtbcAuthorizationWrite(db, [posted]),
    );
    expect(await listBankTransactions(db, 20)).toHaveLength(2);
    expect(
      (
        await db
          .prepare(
            "SELECT transaction_id FROM invoice_transaction_preferences ORDER BY invoice_id",
          )
          .all()
      ).results,
    ).toEqual([
      { transaction_id: pending.recordKey },
      { transaction_id: posted.recordKey },
    ]);
    expect(
      await db
        .prepare("SELECT status FROM bank_transactions WHERE id = ?")
        .bind(pending.recordKey)
        .first("status"),
    ).toBe("pending");
    expect(
      (await db.prepare("PRAGMA foreign_key_check").all()).results,
    ).toEqual([]);
  });

  it.each([
    "卡片不明",
    "不同卡",
    "消費日不明",
    "不同消費日",
    "不同金額",
    "不同幣別",
    "不同方向",
  ])("台新不強配%s", async (scenario) => {
    await taishinSettings();
    const authorization = structuredClone(realtime);
    if (scenario === "卡片不明")
      authorization.value.fmtRealTxListMap[0].cardname = "無卡號";
    await writeTaishin(
      parseTaishinCreditCardData(
        { ...taishinBase, realtime: authorization },
        bankNow,
      ),
    );
    const unposted = structuredClone(unbilled);
    const incoming = parseTaishinCreditCardData(
      { ...taishinBase, unbilled: unposted },
      bankNow,
    );
    if (scenario === "不同卡")
      incoming.bankTransactions[0].raw = { cardLast4: "5678" };
    if (scenario === "消費日不明")
      incoming.bankTransactions[0].authorizedAt = undefined;
    if (scenario === "不同消費日")
      // 授權日為 2026-10-05，明細早兩天超出跨日視窗（-1 ~ +7 天）。
      incoming.bankTransactions[0].authorizedAt = "2026-10-03";
    if (scenario === "不同幣別") incoming.bankTransactions[0].currency = "USD";
    if (scenario === "不同金額") incoming.bankTransactions[0].amount = -253;
    if (scenario === "不同方向") incoming.bankTransactions[0].amount = 252;
    await writeTaishin(incoming);
    expect(
      await db
        .prepare(
          "SELECT COUNT(*) AS n FROM bank_transactions WHERE matched_transaction_id IS NOT NULL",
        )
        .first("n"),
    ).toBe(0);
    expect(await listBankTransactions(db, 20)).toHaveLength(2);
  });

  it("台新正式交易已有決定時保留分類、排除與發票衝突，不覆寫或重新分配關係", async () => {
    await taishinSettings();
    const pending = parseTaishinCreditCardData(
      { ...taishinBase, realtime },
      bankNow,
    );
    const posted = parseTaishinCreditCardData(
      { ...taishinBase, unbilled },
      bankNow,
    );
    await persistStagedSyncWrite(db, {
      records: [...taishinRecords(pending), ...taishinRecords(posted)],
    });
    const pendingId = taishinRecords(pending).find(
      (row) => row.entityType === "bank_transaction",
    )!.recordKey;
    const postedId = taishinRecords(posted).find(
      (row) => row.entityType === "bank_transaction",
    )!.recordKey;
    for (const [id, excluded, category] of [
      [pendingId, 1, "shopping"],
      [postedId, 0, "food"],
    ] as const) {
      await db.batch([
        db
          .prepare(
            "INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, created_at, updated_at) VALUES (?, ?, 't', 't')",
          )
          .bind(id, excluded),
        db
          .prepare(
            "INSERT INTO classification_overrides VALUES (?, 'bank_transaction', ?, ?, 't', 't')",
          )
          .bind(`override:${id}`, id, category),
        db
          .prepare(
            "INSERT INTO invoices (id, connector_id, source_id, invoice_date, amount, created_at, updated_at) VALUES (?, 'einvoice', ?, '2026-10-05', 252, 't', 't')",
          )
          .bind(`invoice:${id}`, id),
        db
          .prepare(
            "INSERT INTO invoice_transaction_preferences VALUES (?, ?, 'linked', 't', 't')",
          )
          .bind(`invoice:${id}`, id),
      ]);
    }
    await writeTaishin(posted);
    expect(
      await db
        .prepare(
          "SELECT excluded_from_calculation FROM bank_transaction_preferences WHERE transaction_id = ?",
        )
        .bind(postedId)
        .first("excluded_from_calculation"),
    ).toBe(0);
    expect(
      await db
        .prepare(
          "SELECT category_id FROM classification_overrides WHERE target_id = ?",
        )
        .bind(postedId)
        .first("category_id"),
    ).toBe("food");
    expect(
      await db
        .prepare(
          "SELECT transaction_id FROM invoice_transaction_preferences WHERE invoice_id = ?",
        )
        .bind(`invoice:${pendingId}`)
        .first("transaction_id"),
    ).toBe(pendingId);
    expect(
      await db
        .prepare(
          "SELECT transaction_id FROM invoice_transaction_preferences WHERE invoice_id = ?",
        )
        .bind(`invoice:${postedId}`)
        .first("transaction_id"),
    ).toBe(postedId);
  });

  it("台新修復舊版遮罩前後的已入帳副本，保留同日同額的另一筆消費", async () => {
    await taishinSettings();
    const feed = structuredClone(unbilled);
    const lines = feed.value.unpostedTx["001TWD"].data[0].txlist;
    lines.push([...lines[0]]);
    lines[0][2] = "DEMO 5555 123456";
    const data = parseTaishinCreditCardData(
      { ...taishinBase, unbilled: feed },
      bankNow,
    );
    const masked = data.bankTransactions.find(
      (row) => row.description === "DEMO ****3456",
    )!;
    const old = {
      ...masked,
      description: lines[0][2],
      sourceId: masked.sourceId.replace("****3456", "5555123456"),
    };
    await persistStagedSyncWrite(db, {
      records: [
        ...taishinRecords(data),
        bankTransactionRecord("taishin", old, now),
      ],
    });
    const empty = parseTaishinCreditCardData(taishinBase, bankNow);
    await writeTaishin(empty);
    await writeTaishin(data);
    expect(
      (await listBankTransactions(db, 20))
        .map((row) => row.description)
        .sort((a, b) => (a ?? "").localeCompare(b ?? "", "en")),
    ).toEqual(["DEMO ****3456", "DEMO SHOP TAIPEI"]);
  });

  it("台新相同 ID 入帳及舊版借用授權 ID 的正式紀錄維持一筆", async () => {
    await taishinSettings();
    const pending = parseTaishinCreditCardData(
      { ...taishinBase, realtime },
      bankNow,
    );
    await writeTaishin(pending);
    const sameId = structuredClone(pending);
    sameId.bankTransactions[0].status = "posted";
    sameId.bankTransactions[0].postedDate = "2026-10-06";
    sameId.bankTransactions[0].authorizedAt = "2026-10-05";
    await writeTaishin(sameId);
    const official = parseTaishinCreditCardData(
      { ...taishinBase, unbilled },
      bankNow,
    );
    expect((await writeTaishin(official)).bankTransactions).toBe(0);
    expect(await listBankTransactions(db, 20)).toHaveLength(1);
    expect((await listBankTransactions(db, 20))[0].authorizedAt).toBe(
      "2026-10-05T09:15:30+08:00",
    );
  });

  it("彰化銀行：信用卡明細在帳單視窗移動、缺期與分期下不重複也不互相覆寫；還清的貸款停用、再出現時恢復", async () => {
    await db
      .prepare(
        "INSERT INTO connector_settings (id, connector_id, encrypted_config, sync_cursor, created_at, updated_at) VALUES ('chb', 'chb', 'config', 'old-cursor', 't', 't')",
      )
      .run();
    // 合成資料，欄位依實機回應。
    const row = (
      trxnDate: string,
      postDate: string,
      memo: string,
      billAmt: string,
    ) => ({
      trxnDate,
      postDate,
      memo,
      trxnAmt: billAmt,
      trxnCurr: "TWD",
      billAmt,
      chNO: "1234",
    });
    const statement = (stmtDate: string, info: unknown[]) => ({
      stmtDate,
      dueDate: "",
      begBal: "0",
      pmtBal: "0",
      adjustBal: "0",
      prinBal: "0",
      totalCurrentBal: "0",
      minRepay: "0",
      info,
    });
    const loan = {
      accTypeName: "信用貸款",
      account: "0000-99-12345-6-0001",
      moneyType: "TWD",
      actBal: "2,000.00",
      key: "0000991234560001~~~00~~~",
    };
    const write = async (
      payload: Partial<ChbPayloads>,
      encryptedConfig = "config",
    ) => {
      const data = parseChbData(
        { twTransactions: [], fcTransactions: [], ...payload },
        new Date("2026-10-01T04:00:00Z"),
      );
      const guard = { connectorId: "chb", encryptedConfig } as const;
      return persistStagedSyncWrite(db, {
        records: [
          ...data.bankAccounts.map((item) =>
            bankAccountRecord("chb", item, now),
          ),
          ...data.bankBalanceSnapshots.map((item) =>
            bankBalanceSnapshotRecord("chb", item, now),
          ),
          ...data.bankTransactions.map((item) =>
            bankTransactionRecord("chb", item, now),
          ),
          ...data.creditCardBills.map((item) =>
            creditCardBillRecord("chb", item, now),
          ),
        ],
        settingsGuard: guard,
        afterPromoteStatements: [
          linkCanonicalBankAccountsStatement(db, guard),
          ...(data.loanSourceIds
            ? [
                deactivateMissingChbLoanAccountsStatement(
                  db,
                  data.loanSourceIds,
                  now,
                  guard,
                ),
              ]
            : []),
        ],
      });
    };
    const stored = async () =>
      (
        await db
          .prepare(
            "SELECT amount, posted_date, description FROM bank_transactions WHERE connector_id = 'chb' ORDER BY source_id",
          )
          .all<Record<string, unknown>>()
      ).results;

    // 同卡、同消費日、同金額的兩筆真實消費：X 在九月帳單，Y 在十月帳單。
    const x = statement("2026/09/30", [
      row("2026/09/28", "2026/09/29", "X", "100.00"),
    ]);
    const y = statement("2026/10/31", [
      row("2026/09/28", "2026/10/02", "Y", "100.00"),
    ]);
    const both = [
      { amount: -100, posted_date: "2026-09-29", description: "X" },
      { amount: -100, posted_date: "2026-10-02", description: "Y" },
    ];
    await write({ card: { bills: [y, x] } });
    expect(await stored()).toEqual(both);
    // 重抓相同資料不增加交易；九月帳單沒有取得或已離開視窗時，Y 不會改用 X 的 ID 覆寫 X。
    expect((await write({ card: { bills: [y, x] } })).bankTransactions).toBe(0);
    await write({ card: { bills: [y] } });
    expect(await stored()).toEqual(both);

    // 分期：每期一列，消費日與金額相同。每次同步只帶最近三期，六期後要有六筆。
    const months = ["03", "04", "05", "06", "07", "08"];
    const installment = (month: string) =>
      statement(`2026/${month}/28`, [
        row("2026/03/10", `2026/${month}/11`, `分期 ${month}`, "1,000.00"),
      ]);
    for (let end = 1; end <= months.length; end += 1) {
      await write({
        card: {
          bills: months
            .slice(Math.max(0, end - 3), end)
            .map(installment)
            .reverse(),
        },
      });
    }
    const rows = await stored();
    expect(
      rows
        .filter((item) => item.amount === -1000)
        .map((item) => item.description),
    ).toEqual(months.map((month) => `分期 ${month}`));
    expect(rows.reduce((sum, item) => sum + Number(item.amount), 0)).toBe(
      -6200,
    );

    // 貸款：清單完整且沒有這筆時停用，保留快照；查無資料（不完整）時不動；再出現時恢復。
    const loanState = async () =>
      (
        await db
          .prepare(
            "SELECT inactive_at FROM bank_accounts WHERE connector_id = 'chb' AND account_type = 'loan'",
          )
          .all<{ inactive_at: string | null }>()
      ).results.map((item) => item.inactive_at);
    await write({
      loans: { generalLoanSuccess: true, generalLoanData: [loan] },
    });
    expect(await loanState()).toEqual([null]);
    await write({ loans: {} });
    expect(await loanState()).toEqual([null]);
    await write({ loans: { generalLoanSuccess: true, generalLoanData: [] } });
    expect(await loanState()).toEqual([now]);
    await write({
      loans: { generalLoanSuccess: true, generalLoanData: [loan] },
    });
    expect(await loanState()).toEqual([null]);
    // 同步期間設定已變更：中止 batch 並拋出 ConnectorSettingsChangedError，暫存資料被清除，也不停用貸款。
    await expect(
      write(
        { loans: { generalLoanSuccess: true, generalLoanData: [] } },
        "changed",
      ),
    ).rejects.toBeInstanceOf(ConnectorSettingsChangedError);
    expect(await loanState()).toEqual([null]);
  });

  it("台新 promotion 失敗一起回滾配對與 cursor，憑證變更後舊同步也不能移動偏好", async () => {
    await taishinSettings();
    const pending = parseTaishinCreditCardData(
      { ...taishinBase, realtime },
      bankNow,
    );
    const posted = parseTaishinCreditCardData(
      { ...taishinBase, unbilled },
      bankNow,
    );
    await writeTaishin(pending);
    const prepared = await prepareTaishinAuthorizationWrite(
      db,
      taishinRecords(posted),
      "config",
    );
    const finalize = connectorStateStatement(
      db,
      "taishin",
      "new-session",
      null,
      "new-cursor",
      now,
      "config",
    );
    await expect(
      persistStagedSyncWrite(db, {
        records: prepared.records,
        settingsGuard: { connectorId: "taishin", encryptedConfig: "config" },
        afterPromoteStatements: prepared.afterPromoteStatements,
        finalizeStatements: [
          finalize,
          db.prepare(
            "INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, created_at, updated_at) VALUES ('missing', 1, 't', 't')",
          ),
        ],
      }),
    ).rejects.toThrow();
    expect(
      await db
        .prepare("SELECT COUNT(*) AS n FROM bank_transactions")
        .first("n"),
    ).toBe(1);
    expect(
      await db
        .prepare("SELECT matched_transaction_id FROM bank_transactions")
        .first("matched_transaction_id"),
    ).toBeNull();
    expect(
      await db
        .prepare(
          "SELECT sync_cursor FROM connector_settings WHERE connector_id = 'taishin'",
        )
        .first("sync_cursor"),
    ).toBe("old-cursor");
    // Both transactions already exist: clearing staging alone would not protect
    // their relationship from a stale authorization promotion.
    await persistStagedSyncWrite(db, { records: taishinRecords(posted) });
    const stale = await prepareTaishinAuthorizationWrite(db, [], "config");
    await db
      .prepare(
        "UPDATE connector_settings SET encrypted_config = 'changed' WHERE connector_id = 'taishin'",
      )
      .run();
    await expect(
      persistStagedSyncWrite(db, {
        records: stale.records,
        settingsGuard: { connectorId: "taishin", encryptedConfig: "config" },
        afterPromoteStatements: stale.afterPromoteStatements,
        finalizeStatements: [finalize],
      }),
    ).rejects.toBeInstanceOf(ConnectorSettingsChangedError);
    expect(
      await db
        .prepare(
          "SELECT COUNT(*) AS n FROM bank_transactions WHERE matched_transaction_id IS NOT NULL",
        )
        .first("n"),
    ).toBe(0);
    expect(
      await db
        .prepare(
          "SELECT encrypted_config, sync_cursor FROM connector_settings WHERE connector_id = 'taishin'",
        )
        .first(),
    ).toEqual({ encrypted_config: "changed", sync_cursor: "old-cursor" });
  });

  it("台新無卡仍保存存款，重抓不增副本，集保同帳戶不重複計入資產", async () => {
    await taishinSettings();
    const deposits = await fetchTaishinDeposits(depositRequest, bankNow);
    const credit = parseTaishinCreditCardData(
      { ...taishinBase, hasCreditCard: false },
      bankNow,
    );
    const merged = {
      bankAccounts: [...deposits.bankAccounts, ...credit.bankAccounts],
      bankBalanceSnapshots: [
        ...deposits.bankBalanceSnapshots,
        ...credit.bankBalanceSnapshots,
      ],
      bankTransactions: [
        ...deposits.bankTransactions,
        ...credit.bankTransactions,
      ],
    };
    const settlement = bankAccountRecord(
      "tdcc",
      {
        sourceId: "settlement:812:1234:TWD",
        accountType: "settlement_cash",
        currency: "TWD",
      },
      now,
    );
    await persistStagedSyncWrite(db, {
      records: [
        settlement,
        bankBalanceSnapshotRecord(
          "tdcc",
          {
            accountId: "settlement:812:1234:TWD",
            sourceId: "balance",
            balance: 1000,
            currency: "TWD",
            asOfAt: bankNow.toISOString(),
          },
          now,
        ),
      ],
    });
    expect((await writeTaishin(merged)).bankTransactions).toBe(5);
    expect((await writeTaishin(merged)).bankTransactions).toBe(0);
    await db
      .prepare(
        "INSERT INTO exchange_rates (currency, rate_to_twd, updated_at) VALUES ('USD', 31, 't') ON CONFLICT(currency) DO UPDATE SET rate_to_twd = 31",
      )
      .run();
    const accounts = await listBankAccounts(db);
    expect(accounts).toHaveLength(3);
    expect(
      accounts.every(
        (row) => row.connectorId === "taishin" && row.bankCode === "812",
      ),
    ).toBe(true);
    expect(accounts.find((row) => row.currency === "TWD")).toMatchObject({
      accountLast4: "1234",
      accountName: "綜合存款 末四碼 1234",
      balance: 2000,
    });
    // API 顯示層保留連接器組好的「帳戶種類 末四碼」，不改回只有末碼。
    expect(
      (await getBankAccounts(db)).find(
        (row) => row.connectorId === "taishin" && row.currency === "TWD",
      )?.accountName,
    ).toBe("綜合存款 末四碼 1234");
    const cathayLoanSourceId = "loan:cathaybk:0000000000000001";
    await persistStagedSyncWrite(db, {
      records: [
        bankAccountRecord(
          "cathaybk",
          {
            sourceId: cathayLoanSourceId,
            accountType: "loan",
            currency: "TWD",
          },
          now,
        ),
        bankBalanceSnapshotRecord(
          "cathaybk",
          {
            accountId: cathayLoanSourceId,
            sourceId: "loan-overview",
            balance: -5_000_000,
            currency: "TWD",
            asOfAt: bankNow.toISOString(),
          },
          now,
        ),
      ],
    });
    await rebuildBankDepositHistory(db, ["2026-10-07"]);
    expect(
      await db
        .prepare(
          "SELECT net_worth FROM net_worth_history WHERE id = 'bank:deposit:2026-10-07'",
        )
        .first("net_worth"),
    ).toBe(5883);
    expect(
      await db
        .prepare(
          "SELECT COUNT(*) AS n FROM bank_balance_snapshots WHERE connector_id = 'taishin'",
        )
        .first("n"),
    ).toBe(3);
  });

  it("台新無查詢權限的帳戶標示只有餘額，權限恢復後重新同步即清除", async () => {
    await taishinSettings();
    const transactionsUnavailableReason = async () =>
      (await getBankAccounts(db)).find(
        (row) => row.connectorId === "taishin" && row.currency === "TWD",
      )?.transactionsUnavailableReason;
    await writeTaishin(
      await fetchTaishinDeposits(
        (path, body) =>
          path.endsWith("/web1/rb0101/query")
            ? Promise.reject(new TaishinDepositNoPermissionError())
            : depositRequest(path, body),
        bankNow,
      ),
    );
    expect(await transactionsUnavailableReason()).toBe("no_permission");
    await writeTaishin(await fetchTaishinDeposits(depositRequest, bankNow));
    expect(await transactionsUnavailableReason()).toBeNull();
  });

  it("重抓與入帳只保留一筆交易、原始時刻及使用者排除決定，空結果也保留歷史", async () => {
    const records = [account, transaction("pending")];
    expect(
      (await persistStagedSyncWrite(db, { records })).bankTransactions,
    ).toBe(1);
    await db
      .prepare(
        "INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, created_at, updated_at) VALUES ('sinopac:purchase', 1, 'created', 'updated')",
      )
      .run();
    for (const records of [
      [transaction("posted")],
      [transaction("pending")],
      [],
    ]) {
      expect(
        (await persistStagedSyncWrite(db, { records })).bankTransactions,
      ).toBe(0);
    }
    expect(
      (
        await db
          .prepare(
            "SELECT id, amount, status, authorized_at, posted_date, raw_payload FROM bank_transactions",
          )
          .all()
      ).results,
    ).toEqual([
      {
        id: "sinopac:purchase",
        amount: -252,
        status: "posted",
        authorized_at: now,
        posted_date: "2026-09-03",
        raw_payload: JSON.stringify({ status: "posted" }),
      },
    ]);
    expect(
      await db.prepare("SELECT * FROM bank_transaction_preferences").first(),
    ).toEqual({
      transaction_id: "sinopac:purchase",
      excluded_from_calculation: 1,
      created_at: "created",
      updated_at: "updated",
      note: null,
    });
  });

  it.each(["sinopac", "cathaybk", "esun", "skbank"])(
    "%s 後續帳單缺欄保留已知資料，零值可更新且已繳不回退",
    async (connectorId) => {
      const card: SyncWriteRecord = {
        ...account,
        recordKey: `${connectorId}:card`,
        payload: {
          ...account.payload,
          id: `${connectorId}:card`,
          connector_id: connectorId,
        },
      };
      const bill: SyncWriteRecord = {
        entityType: "credit_card_bill",
        recordKey: `${connectorId}:bill`,
        payload: {
          id: `${connectorId}:bill`,
          connector_id: connectorId,
          account_id: card.recordKey,
          source_id: "bill",
          billing_period: "2026-09",
          statement_amount: 1000,
          minimum_payment: 75,
          paid_amount: 1000,
          payment_due_date: "2026-10-05",
          statement_closing_date: "2026-09-20",
          is_paid: 1,
          currency: "TWD",
          raw_payload: "{}",
          created_at: now,
          updated_at: now,
        },
      };
      await persistStagedSyncWrite(db, { records: [card, bill] });
      const retainedFields = {
        statement_amount: 1000,
        minimum_payment: 75,
        paid_amount: 1000,
        payment_due_date: "2026-10-05",
        statement_closing_date: "2026-09-20",
        is_paid: 1,
      };
      const selectBill = () =>
        db
          .prepare(
            "SELECT statement_amount, minimum_payment, paid_amount, payment_due_date, statement_closing_date, is_paid FROM credit_card_bills WHERE id = ?",
          )
          .bind(bill.recordKey)
          .first();
      for (const missing of [null, undefined]) {
        await persistStagedSyncWrite(db, {
          records: [
            {
              ...bill,
              payload: {
                ...bill.payload,
                statement_amount: missing,
                minimum_payment: missing,
                paid_amount: missing,
                payment_due_date: missing,
                statement_closing_date: missing,
                is_paid: missing,
              },
            },
          ],
        });
        expect(await selectBill()).toEqual(retainedFields);
      }
      await persistStagedSyncWrite(db, {
        records: [
          {
            ...bill,
            payload: {
              ...bill.payload,
              statement_amount: 0,
              minimum_payment: 0,
              paid_amount: 0,
              payment_due_date: "2026-10-06",
              statement_closing_date: "2026-09-21",
              is_paid: 0,
            },
          },
        ],
      });
      expect(await selectBill()).toEqual({
        statement_amount: 0,
        minimum_payment: 0,
        paid_amount: 0,
        payment_due_date: "2026-10-06",
        statement_closing_date: "2026-09-21",
        is_paid: 1,
      });
    },
  );
  it.each([
    { unpaidAmount: 400, paidAmount: 600, status: "Unmapped", isPaid: 0 },
    { unpaidAmount: 0, paidAmount: 1000, status: "Payed", isPaid: 1 },
  ])(
    "國泰當期 $isPaid 後由歷史同 key 原位更新並保留繳款欄位",
    async ({ unpaidAmount, paidAmount, status, isPaid }) => {
      const sourceId = "credit:cathaybk:main";
      const current = parseCathayCurrentBills(
        {
          success: true,
          returnCode: "0000",
          content: {
            recentBillDate: "2026-09-20",
            twBillInfo: { unPaidAmount: unpaidAmount, paidAmount },
          },
        },
        {
          success: true,
          returnCode: "0000",
          content: {
            currencyBillInfoList: [
              {
                currency: "TWD",
                currencyDataType: "TWD",
                currentMinPaymentAmount: 75,
              },
            ],
          },
        },
        {
          success: true,
          returnCode: "0000",
          content: {
            dueDate: "2026-10-05",
            twdBillDetail: { payBillStatus: status },
          },
        },
        sourceId,
      );
      const history = parseCathayHistoryBills(
        [
          {
            billDate: "2026-09-19",
            twdAmount: 1234,
            usdAmount: null,
            billStatus: "",
          },
        ],
        sourceId,
        "2026-09-20",
      ).map((bill) => ({ ...bill, sourceId: "history:2026-09:TWD" }));
      const first = creditCardBillRecord(
        "cathaybk",
        current.creditCardBills[0],
        "2026-09-01T00:00:00Z",
      );
      const cathayAccount = bankAccountRecord(
        "cathaybk",
        {
          sourceId,
          institutionName: "國泰世華銀行",
          accountType: "credit",
          currency: "TWD",
        },
        now,
      );
      await persistStagedSyncWrite(db, { records: [cathayAccount, first] });
      const before = await db
        .prepare("SELECT id, created_at FROM credit_card_bills")
        .first<{ id: string; created_at: string }>();
      await persistStagedSyncWrite(db, {
        records: [
          creditCardBillRecord("cathaybk", history[0], "2026-09-02T00:00:00Z"),
        ],
      });
      expect(
        await db
          .prepare("SELECT COUNT(*) AS n FROM credit_card_bills")
          .first("n"),
      ).toBe(1);
      expect(
        await db
          .prepare(
            "SELECT id, source_id, statement_amount, minimum_payment, paid_amount, is_paid, payment_due_date, statement_closing_date, raw_payload, created_at, updated_at FROM credit_card_bills",
          )
          .first(),
      ).toEqual({
        id: before!.id,
        source_id: history[0].sourceId,
        statement_amount: 1234,
        minimum_payment: 75,
        paid_amount: paidAmount,
        is_paid: isPaid,
        payment_due_date: "2026-10-05",
        statement_closing_date: "2026-09-19",
        raw_payload: JSON.stringify(history[0].raw),
        created_at: before!.created_at,
        updated_at: "2026-09-02T00:00:00Z",
      });
    },
  );
  it.each([
    [null, 1000],
    [undefined, 1000],
    [Number.NaN, 1000],
    [Number.POSITIVE_INFINITY, 1000],
    ["123", 1000],
    [0, 0],
    [-1, -1],
  ])("國泰歷史帳單金額 %s 的保留與有效更新", async (amount, expectedAmount) => {
    const sourceId = "credit:cathaybk:invalid-amount";
    const current = parseCathayCurrentBills(
      {
        success: true,
        returnCode: "0000",
        content: {
          recentBillDate: "2026-09-20",
          twBillInfo: { unPaidAmount: 1, paidAmount: 999 },
        },
      },
      null,
      null,
      sourceId,
    ).creditCardBills[0];
    await persistStagedSyncWrite(db, {
      records: [
        bankAccountRecord(
          "cathaybk",
          {
            sourceId,
            institutionName: "國泰世華銀行",
            accountType: "credit",
            currency: "TWD",
          },
          now,
        ),
        creditCardBillRecord("cathaybk", current, now),
      ],
    });
    const parsed = parseCathayHistoryBills(
      [
        {
          billDate: "2026-09-20",
          twdAmount: amount as unknown as number,
          usdAmount: null,
          billStatus: "",
        },
      ],
      sourceId,
      "2026-09-20",
    )[0];
    await persistStagedSyncWrite(db, {
      records: [
        creditCardBillRecord("cathaybk", parsed, "2026-09-02T00:00:00Z"),
      ],
    });
    expect(
      await db
        .prepare("SELECT statement_amount FROM credit_card_bills")
        .first("statement_amount"),
    ).toBe(expectedAmount);
  });
  it("暫存後變更憑證時，舊同步不能寫入金融資料或覆蓋新憑證與 cursor", async () => {
    const records = [account, transaction("posted")];
    await stageSyncWriteRecords(db, "stale-run", records);
    await db
      .prepare(
        "UPDATE connector_settings SET encrypted_config = 'new-config', sync_cursor = NULL WHERE connector_id = 'sinopac'",
      )
      .run();
    const staleState = connectorStateStatement(
      db,
      "sinopac",
      "stale-session",
      null,
      "stale-cursor",
      now,
      "old-config",
    );
    const stalePromotion = promoteStagedSyncWrite(db, {
      runId: "stale-run",
      entityTypes: ["bank_account", "bank_transaction"],
      settingsGuard: { connectorId: "sinopac", encryptedConfig: "old-config" },
      finalizeStatements: [staleState],
    });
    await expect(stalePromotion).rejects.toBeInstanceOf(
      ConnectorSettingsChangedError,
    );
    expect(isUserActionError(new ConnectorSettingsChangedError())).toBe(false);
    expect(
      await db
        .prepare("SELECT COUNT(*) AS n FROM sync_write_staging")
        .first("n"),
    ).toBe(0);
    expect(
      await db.prepare("SELECT COUNT(*) AS n FROM bank_accounts").first("n"),
    ).toBe(0);
    expect(
      await db
        .prepare("SELECT COUNT(*) AS n FROM bank_transactions")
        .first("n"),
    ).toBe(0);
    expect(
      await updateConnectorEncryptedConfigIfCurrent(
        db,
        "sinopac",
        "old-config",
        "stale-session",
      ),
    ).toBe(false);
    expect((await staleState.run()).meta.changes).toBe(0);
    expect(
      await db
        .prepare("SELECT encrypted_config, sync_cursor FROM connector_settings")
        .first(),
    ).toEqual({ encrypted_config: "new-config", sync_cursor: null });
    expect(
      (
        await persistStagedSyncWrite(db, {
          records,
          settingsGuard: {
            connectorId: "sinopac",
            encryptedConfig: "new-config",
          },
          finalizeStatements: [
            connectorStateStatement(
              db,
              "sinopac",
              "current-session",
              null,
              "current-cursor",
              now,
              "new-config",
            ),
          ],
        })
      ).bankTransactions,
    ).toBe(1);
    expect(
      await db
        .prepare("SELECT encrypted_config, sync_cursor FROM connector_settings")
        .first(),
    ).toEqual({
      encrypted_config: "current-session",
      sync_cursor: "current-cursor",
    });
  });
});
