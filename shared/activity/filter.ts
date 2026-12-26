import { activityCashFlow, type ActivityFlow } from "./flow";
import { activityDateKey } from "./list";
import type { ActivityItem } from "./types";

export const CASH_FLOW_INCLUSIONS = ["all", "included", "excluded"] as const;
export type CashFlowInclusion = (typeof CASH_FLOW_INCLUSIONS)[number];

export type ActivityFlowFilter = "all" | ActivityFlow;
export type ActivitySourceFilter =
  "all" | "bank" | "card" | "invoice" | "manual";

export interface ActivityCategoryFilter {
  flow: ActivityFlow;
  category: string;
}

export interface ActivityListFilters {
  month: string;
  flow: ActivityFlowFilter;
  source: ActivitySourceFilter;
  search: string;
  category: ActivityCategoryFilter | null;
  /** 依是否排除統計計算篩選，預設全部列出。 */
  cashFlowInclusion?: CashFlowInclusion;
  /** 只列出計入支出的未配對發票。 */
  unmatchedInvoicesOnly?: boolean;
  from?: string;
  to?: string;
  categoryId?: string;
}

/** 未配對到交易、以發票金額計入支出的活動；已排除計算的發票不算。 */
export function isCountedUnmatchedInvoice(item: ActivityItem) {
  return (
    item.source === "invoice" &&
    !item.excludedFromCalculation &&
    activityCashFlow(item) === "expense"
  );
}

export function filterActivities(
  items: ActivityItem[],
  filters: ActivityListFilters,
) {
  const normalizedSearch = filters.search.trim().toLowerCase();
  const inclusion = filters.cashFlowInclusion ?? "all";

  return items.filter((item) => {
    const itemFlow = activityCashFlow(item);
    const matchesFlow = filters.flow === "all" || itemFlow === filters.flow;
    const matchesSource =
      filters.source === "all" ||
      item.source === filters.source ||
      (filters.source === "invoice" && Boolean(item.invoiceId)) ||
      (filters.source === "manual" && item.manual === true);
    const matchesSearch =
      !normalizedSearch ||
      `${item.title} ${item.subtitle} ${item.institutionName ?? ""} ${item.accountName ?? ""} ${item.category} ${item.searchText ?? ""} ${item.note ?? ""}`
        .toLowerCase()
        .includes(normalizedSearch) ||
      item.matchedInvoiceLines?.some((line) =>
        line.description.toLowerCase().includes(normalizedSearch),
      );
    const matchesCategory =
      !filters.category ||
      (item.category === filters.category.category &&
        itemFlow === filters.category.flow);

    return (
      activityDateKey(item).startsWith(filters.month) &&
      (!filters.from || activityDateKey(item) >= filters.from) &&
      (!filters.to || activityDateKey(item) <= filters.to) &&
      (!filters.categoryId ||
        (item.categoryId ?? item.source) === filters.categoryId) &&
      matchesFlow &&
      (inclusion === "all" ||
        Boolean(item.excludedFromCalculation) === (inclusion === "excluded")) &&
      (!filters.unmatchedInvoicesOnly || isCountedUnmatchedInvoice(item)) &&
      matchesSource &&
      matchesSearch &&
      matchesCategory
    );
  });
}
