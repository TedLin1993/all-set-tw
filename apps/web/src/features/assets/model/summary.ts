import { connectorBankCode } from "@taiwan-fin-hub/shared";
import {
  cardAccountCount,
  depositAccountCount,
} from "@/data/bank/account-groups";
import type { BankAccountRow } from "@/data/bank/types";
import { calculateNetWorth } from "@/data/assets/net-worth";
import { rateMap } from "@/shared/format/financial";

export interface InstitutionAssetGroup {
  key: string;
  institution: string;
  accounts: BankAccountRow[];
  cards: BankAccountRow[];
  loans: BankAccountRow[];
  /** 存款帳戶數；同一帳號的不同幣別只算一個，與銀行的帳戶數一致。 */
  depositAccountCount: number;
  /** 信用卡帳戶數；同一帳戶的不同幣別（例如台幣與日幣帳單）只算一個。 */
  cardAccountCount: number;
  assetTotalTwd: number;
  debtTotalTwd: number;
  loanDebtTotalTwd: number;
  loanCategoryTotals: { housing: number; personal: number; other: number };
  hasUnknownCardBalance: boolean;
  hasUnknownLoanBalance: boolean;
  foreignCurrencies: string[];
}

function institutionKey(account: BankAccountRow) {
  const bankCode = account.bankCode ?? connectorBankCode(account.connectorId);
  return bankCode ? `bank:${bankCode}` : `connector:${account.connectorId}`;
}

export function calculateAssetSummary(
  input: Parameters<typeof calculateNetWorth>[0],
) {
  const { bank, rates } = input;
  const rateValues = rateMap(rates);
  const toTwd = (value: number, currency: string) =>
    currency === "TWD" ? value : value * (rateValues[currency] ?? 0);
  const groups = bank.accounts.reduce<Record<string, BankAccountRow[]>>(
    (result, account) => {
      (result[institutionKey(account)] ??= []).push(account);
      return result;
    },
    {},
  );
  const institutionGroups: InstitutionAssetGroup[] = Object.entries(groups)
    .map(([key, groupedAccounts]) => {
      const accounts = groupedAccounts.filter(
        (account) =>
          account.accountType !== "credit" && account.accountType !== "loan",
      );
      const cards = groupedAccounts.filter(
        (account) => account.accountType === "credit",
      );
      const loans = groupedAccounts.filter(
        (account) => account.accountType === "loan",
      );
      return {
        key,
        institution:
          groupedAccounts.find((account) => account.institutionName)
            ?.institutionName ??
          groupedAccounts[0]?.connectorId ??
          "金融機構",
        accounts: [...accounts].sort(
          (a, b) =>
            toTwd(b.balance ?? 0, b.currency) -
            toTwd(a.balance ?? 0, a.currency),
        ),
        cards: [...cards].sort(
          (a, b) =>
            Math.abs(toTwd(b.balance ?? 0, b.currency)) -
            Math.abs(toTwd(a.balance ?? 0, a.currency)),
        ),
        depositAccountCount: depositAccountCount(accounts),
        cardAccountCount: cardAccountCount(cards),
        assetTotalTwd: accounts.reduce(
          (sum, account) => sum + toTwd(account.balance ?? 0, account.currency),
          0,
        ),
        hasUnknownCardBalance: cards.some((card) => card.balance == null),
        debtTotalTwd: cards.reduce(
          (sum, account) => sum - toTwd(account.balance ?? 0, account.currency),
          0,
        ),
        loans: [...loans].sort(
          (a, b) =>
            Math.abs(toTwd(b.balance ?? 0, b.currency)) -
            Math.abs(toTwd(a.balance ?? 0, a.currency)),
        ),
        loanDebtTotalTwd: loans.reduce(
          (sum, account) => sum - toTwd(account.balance ?? 0, account.currency),
          0,
        ),
        loanCategoryTotals: {
          housing: loans
            .filter((loan) => loan.loanCategory === "housing")
            .reduce(
              (sum, loan) => sum - toTwd(loan.balance ?? 0, loan.currency),
              0,
            ),
          personal: loans
            .filter((loan) => loan.loanCategory === "personal")
            .reduce(
              (sum, loan) => sum - toTwd(loan.balance ?? 0, loan.currency),
              0,
            ),
          other: loans
            .filter((loan) => loan.loanCategory === "other")
            .reduce(
              (sum, loan) => sum - toTwd(loan.balance ?? 0, loan.currency),
              0,
            ),
        },
        hasUnknownLoanBalance: loans.some((loan) => loan.balance == null),
        foreignCurrencies: [
          ...new Set(
            groupedAccounts
              .map((account) => account.currency)
              .filter((currency) => currency !== "TWD"),
          ),
        ],
      };
    })
    .sort(
      (a, b) =>
        b.assetTotalTwd - a.assetTotalTwd ||
        b.loanDebtTotalTwd - a.loanDebtTotalTwd ||
        b.debtTotalTwd - a.debtTotalTwd ||
        a.institution.localeCompare(b.institution, "zh-TW"),
    );

  return { ...calculateNetWorth(input), institutionGroups };
}
