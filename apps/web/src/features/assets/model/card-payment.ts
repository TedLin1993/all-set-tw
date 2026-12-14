import type { CreditCardBillRow } from "@/data/bank/types";
import { formatCurrency } from "@/shared/format/financial";

export function cardPayment(bill: CreditCardBillRow) {
  const { statementAmount, paidAmount, isPaid, currency } = bill;
  if (statementAmount != null && statementAmount <= 0)
    return { status: "無需繳款" };
  if (
    isPaid === 1 ||
    (statementAmount != null &&
      paidAmount != null &&
      paidAmount >= statementAmount)
  )
    return { status: "已繳清" };
  if (statementAmount != null && paidAmount != null && paidAmount > 0)
    return {
      status: `部分繳款 · 已繳 ${formatCurrency(paidAmount, currency)}`,
      remaining: statementAmount - paidAmount,
    };
  if (isPaid !== 0) return { status: "狀態未知" };
  // 只確認未繳清時，不能推斷已繳金額為零。
  return {
    status: paidAmount === 0 ? "未繳款" : "待繳 · 已繳金額未知",
    remaining: statementAmount,
  };
}
