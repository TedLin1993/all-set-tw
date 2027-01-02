import {
  bankTransactionExists,
  upsertCalculationPreference,
} from "./calculation-repository";
import {
  isCardPaymentReceivedText,
  isDepositCardPaymentText,
} from "./card-payment-matching";

export type CalculationTransaction = {
  transferPeerId?: string | null;
  accountType?: string | null;
  amount?: number;
  description?: string | null;
  counterparty?: string | null;
  calculationPreference?: number | null;
  classificationExcludedFromCalculation?: boolean | null;
  stalePending?: boolean | null;
};

export class BankTransactionNotFoundError extends Error {}

export function isDefaultCalculationExcluded(
  transaction: CalculationTransaction,
) {
  if (transaction.stalePending) return true;
  if (transaction.accountType === "time_deposit" && transaction.transferPeerId)
    return true;
  // 新光併入台新時，台新把轉入帳戶的原有餘額記成一筆存入，不是收入。
  if (transaction.description?.includes("新光轉籍")) return true;
  if (isDepositCardPaymentText(transaction)) return true;
  if (isCardPaymentReceivedText(transaction)) return true;
  return false;
}

export function resolveCalculationExclusion(
  transaction: CalculationTransaction,
) {
  if (
    transaction.calculationPreference === 0 ||
    transaction.calculationPreference === 1
  ) {
    return transaction.calculationPreference === 1;
  }
  if (transaction.classificationExcludedFromCalculation) return true;
  return isDefaultCalculationExcluded(transaction);
}

export async function setCalculationPreference(
  db: D1Database,
  transactionId: string,
  excludedFromCalculation: boolean,
) {
  if (!(await bankTransactionExists(db, transactionId))) {
    throw new BankTransactionNotFoundError();
  }
  await upsertCalculationPreference(
    db,
    transactionId,
    excludedFromCalculation,
    new Date().toISOString(),
  );
}
