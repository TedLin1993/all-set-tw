import type { QueryClient } from "@tanstack/svelte-query";
import { collectPaymentReminders } from "@taiwan-fin-hub/shared";
import type { ExchangeRateRow } from "@/data/assets/types";
import type {
  BankAccountRow,
  BankData,
  CreditCardBillRow,
} from "@/data/bank/types";
import { getActionableSyncJobs } from "@/data/connectors/sync-status";
import type { SyncJobRow } from "@/data/connectors/types";
import { queryKeys } from "@/shared/api/query-keys";
import { rateMap } from "@/shared/format/financial";
import { setAppBadgeCount } from "@/shared/pwa/badge";

const BADGE_RELEVANT_PREFIXES = new Set([
  "sync-jobs",
  "bank",
  "creditCardBills",
  "exchange-rates",
]);

function readCachedAccounts(queryClient: QueryClient): BankAccountRow[] | null {
  let freshest: { updatedAt: number; accounts: BankAccountRow[] } | null = null;
  for (const query of queryClient
    .getQueryCache()
    .findAll({ queryKey: queryKeys.bank })) {
    if (query.state.status !== "success" || query.state.data === undefined) {
      continue;
    }
    let accounts: BankAccountRow[] | null = null;
    if (query.queryKey[1] === "accounts" && Array.isArray(query.state.data)) {
      accounts = query.state.data as BankAccountRow[];
    } else {
      const data = query.state.data as BankData | undefined;
      if (data && Array.isArray(data.accounts)) {
        accounts = data.accounts;
      }
    }
    if (
      accounts &&
      (!freshest || query.state.dataUpdatedAt > freshest.updatedAt)
    ) {
      freshest = {
        updatedAt: query.state.dataUpdatedAt,
        accounts,
      };
    }
  }
  return freshest?.accounts ?? null;
}

function readCachedBills(queryClient: QueryClient): CreditCardBillRow[] | null {
  let freshest: { updatedAt: number; bills: CreditCardBillRow[] } | null = null;
  for (const query of queryClient
    .getQueryCache()
    .findAll({ queryKey: queryKeys.bills })) {
    const data = query.state.data as CreditCardBillRow[] | undefined;
    if (
      query.state.status === "success" &&
      Array.isArray(data) &&
      (!freshest || query.state.dataUpdatedAt > freshest.updatedAt)
    ) {
      freshest = { updatedAt: query.state.dataUpdatedAt, bills: data };
    }
  }
  return freshest?.bills ?? null;
}

export function computeAppBadgeCount(
  queryClient: QueryClient,
  now: Date = new Date(),
): number | null {
  const jobs = queryClient.getQueryData<SyncJobRow[]>(queryKeys.syncJobs);
  const accounts = readCachedAccounts(queryClient);
  const bills = readCachedBills(queryClient);

  if (!jobs && (!accounts || !bills)) return null;

  const actionableSyncs = jobs ? getActionableSyncJobs(jobs).length : 0;
  let paymentReminders = 0;
  if (accounts && bills) {
    const rates =
      queryClient.getQueryData<ExchangeRateRow[]>(queryKeys.exchangeRates) ??
      [];
    paymentReminders = collectPaymentReminders(
      accounts,
      bills,
      now,
      rateMap(rates),
    ).reminders.length;
  }

  return actionableSyncs + paymentReminders;
}

export interface AppBadgeSyncOptions {
  isDemoMode: () => boolean;
  setBadge?: (count: number) => Promise<void> | void;
  now?: () => Date;
}

export function createAppBadgeSync(
  queryClient: QueryClient,
  options: AppBadgeSyncOptions,
) {
  const applyBadge = options.setBadge ?? ((count) => setAppBadgeCount(count));
  const now = options.now ?? (() => new Date());
  let lastApplied: number | null = null;

  function sync() {
    if (options.isDemoMode()) {
      if (lastApplied !== 0) {
        lastApplied = 0;
        void applyBadge(0);
      }
      return;
    }

    const next = computeAppBadgeCount(queryClient, now());
    if (next === null || next === lastApplied) return;
    lastApplied = next;
    void applyBadge(next);
  }

  function start(): () => void {
    sync();
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" && event.type !== "removed") return;
      const prefix = event.query.queryKey[0];
      if (typeof prefix === "string" && BADGE_RELEVANT_PREFIXES.has(prefix)) {
        sync();
      }
    });
    return () => {
      unsubscribe();
    };
  }

  return { start, sync };
}
