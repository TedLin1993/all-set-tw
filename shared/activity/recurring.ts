import type { RecurringExpense } from "../api/activity";
import type { BankTransactionResponse } from "../api/bank";

export function canUseRecurringSource(transaction: BankTransactionResponse) {
  return (
    transaction.amount < 0 &&
    !transaction.transferPeerId &&
    !transaction.stalePending &&
    !transaction.classification?.refund
  );
}

export function includesRecurringTransaction(
  item: RecurringExpense,
  id: string,
) {
  return (
    item.sourceTransactionId === id ||
    item.history.some((charge) => charge.transactionId === id) ||
    !!item.additionalCharges?.some((charge) => charge.transactionId === id)
  );
}

export function shiftRecurringMonth(month: string, offset: number) {
  const [year, m] = month.split("-").map(Number);
  return new Date(Date.UTC(year, m - 1 + offset, 1)).toISOString().slice(0, 7);
}

export function recurringDue(month: string, day: number) {
  const [year, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return month + "-" + String(Math.min(last, day)).padStart(2, "0");
}
export function recurringDay(date: string) {
  return Number(date.slice(8, 10));
}
export function nextRecurringDue(
  anchor: string,
  interval: number,
  today: string,
  alreadyCharged = false,
) {
  const month = anchor.slice(0, 7);
  const gap =
    (Number(today.slice(0, 4)) - Number(month.slice(0, 4))) * 12 +
    Number(today.slice(5, 7)) -
    Number(month.slice(5, 7));
  const offset = Math.max(
    alreadyCharged ? interval : 0,
    Math.ceil(gap / interval) * interval,
  );
  const date = recurringDue(
    shiftRecurringMonth(month, offset),
    recurringDay(anchor),
  );
  return date < today
    ? recurringDue(
        shiftRecurringMonth(month, offset + interval),
        recurringDay(anchor),
      )
    : date;
}
