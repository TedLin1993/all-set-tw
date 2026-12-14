import type {
  ActivityBoundsResponse,
  ActivityItem,
  CashFlowInclusion,
} from "@taiwan-fin-hub/shared";
import { infiniteQueryOptions, queryOptions } from "@tanstack/svelte-query";
import type { ApiClient } from "@/shared/api/client";
import type { BankData } from "@/data/bank/types";
import type { InvoiceSummaryRow } from "@/data/invoices/types";
import type { InvestmentTransactionRow } from "@/data/investments/types";

export const activityBoundsQuery = (getApi: () => ApiClient) =>
  queryOptions({
    queryKey: ["bank", "activity-bounds"],
    queryFn: () => getApi().get<ActivityBoundsResponse>("/api/activity/bounds"),
  });

export interface ActivitySearchPage {
  items: ActivityItem[];
  bank: BankData;
  invoices: InvoiceSummaryRow[];
  trades: InvestmentTransactionRow[];
  nextCursor: string | null;
}

export function activitySearchQuery(
  getApi: () => ApiClient,
  q: string,
  from = "",
  to = "",
  source = "all",
  flow = "all",
  category = "",
  minAmount?: number,
  maxAmount?: number,
  cashFlowInclusion: CashFlowInclusion = "all",
) {
  return infiniteQueryOptions({
    queryKey: [
      "bank",
      "activity-search",
      q,
      from,
      to,
      source,
      flow,
      category,
      minAmount,
      maxAmount,
      cashFlowInclusion,
    ],
    enabled:
      (Boolean(q.trim()) || minAmount != null || maxAmount != null) &&
      (!from || !to || from <= to),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ q, source, flow });
      if (minAmount != null) params.set("minAmount", String(minAmount));
      if (maxAmount != null) params.set("maxAmount", String(maxAmount));
      params.set("cashFlowInclusion", cashFlowInclusion);
      if (category) params.set("category", category);
      if (from) params.set("from", from);
      if (to) params.set("to", to);
      if (pageParam) params.set("cursor", pageParam);
      return getApi().get<ActivitySearchPage>(`/api/activity/search?${params}`);
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
}
