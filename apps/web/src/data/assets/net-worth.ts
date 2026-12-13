import type { ExchangeRateRow, ManualAssetRow } from "./types";
import { depositAccountCount } from "@/data/bank/account-groups";
import type { BankData } from "@/data/bank/types";
import {
  isCryptoPosition,
  listedHoldingCount,
} from "@/data/investments/holding-groups";
import type { InvestmentRow } from "@/data/investments/types";
import {
  missingExchangeRateCurrencies,
  rateMap,
} from "@/shared/format/financial";

/** 最新估值為 0 的手動資產視為已結清（例如投資到期回收）；尚未估值的不算。 */
export function isSettledManualAsset(asset: ManualAssetRow) {
  return asset.value === 0;
}

export function calculateNetWorth({
  bank,
  investments,
  manualAssets,
  rates,
}: {
  bank: BankData;
  investments: InvestmentRow[];
  manualAssets: ManualAssetRow[];
  rates?: ExchangeRateRow[];
}) {
  const rateValues = rateMap(rates);
  const toTwd = (value: number, currency: string) =>
    currency === "TWD" ? value : value * (rateValues[currency] ?? 0);
  const deposits = bank.accounts.filter(
    (account) =>
      account.accountType !== "credit" && account.accountType !== "loan",
  );
  const cards = bank.accounts.filter(
    (account) => account.accountType === "credit",
  );
  const loans = bank.accounts.filter(
    (account) => account.accountType === "loan",
  );
  const missingCurrencies = missingExchangeRateCurrencies(
    [
      ...deposits.map((account) => ({
        currency: account.currency,
        amount: account.balance ?? 0,
      })),
      ...cards.map((account) => ({
        currency: account.currency,
        amount: Math.abs(account.balance ?? 0),
      })),
      ...loans.map((account) => ({
        currency: account.currency,
        amount: Math.abs(account.balance ?? 0),
      })),
      ...investments.map((item) => ({
        currency: item.currency,
        amount: (item.marketValue ?? 0) + (item.cashBalance ?? 0),
      })),
      ...manualAssets.map((item) => ({
        currency: item.currency,
        amount: item.value ?? 0,
      })),
    ],
    rateValues,
  );
  const bankTotal = deposits.reduce(
    (sum, account) => sum + toTwd(account.balance ?? 0, account.currency),
    0,
  );
  const positionTotal = (rows: InvestmentRow[]) =>
    rows.reduce(
      (sum, item) =>
        sum +
        toTwd((item.marketValue ?? 0) + (item.cashBalance ?? 0), item.currency),
      0,
    );
  const securityPositions = investments.filter(
    (item) => !isCryptoPosition(item),
  );
  const cryptoPositions = investments.filter(isCryptoPosition);
  const investmentTotal = positionTotal(securityPositions);
  const cryptoTotal = positionTotal(cryptoPositions);
  const manualTotal = manualAssets.reduce(
    (sum, item) => sum + toTwd(item.value ?? 0, item.currency),
    0,
  );
  const cardDebt = cards.reduce(
    (sum, account) => sum - toTwd(account.balance ?? 0, account.currency),
    0,
  );
  const loanDebt = loans.reduce(
    (sum, account) => sum - toTwd(account.balance ?? 0, account.currency),
    0,
  );
  const grossAssets = bankTotal + investmentTotal + cryptoTotal + manualTotal;

  return {
    deposits,
    depositAccountCount: depositAccountCount(deposits),
    cards,
    loans,
    bankTotal,
    securityPositions,
    cryptoPositions,
    holdingCount: listedHoldingCount(securityPositions, rateValues),
    cryptoHoldingCount: cryptoPositions.length
      ? listedHoldingCount(cryptoPositions, rateValues)
      : null,
    investmentTotal,
    cryptoTotal,
    manualTotal,
    cardDebt,
    loanDebt,
    hasUnknownCardBalance: cards.some((card) => card.balance == null),
    hasUnknownLoanBalance: loans.some((loan) => loan.balance == null),
    grossAssets,
    netWorth: grossAssets - cardDebt - loanDebt,
    manualCount: manualAssets.filter((asset) => !isSettledManualAsset(asset))
      .length,
    missingCurrencies,
  };
}
