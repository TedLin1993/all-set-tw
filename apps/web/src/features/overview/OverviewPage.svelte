<script lang="ts">
  import {
    ChartNoAxesCombined,
    ChevronDown,
    ChevronRight,
    CreditCard,
    Repeat2,
    RefreshCw,
  } from "@lucide/svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import NetWorthSummary, {
    type AssetSection,
  } from "@/shared/ui/NetWorthSummary.svelte";
  import { createAssetSync } from "@/data/assets/asset-sync.svelte";
  import { calculateNetWorth } from "@/data/assets/net-worth";
  import Button from "@/shared/ui/Button.svelte";
  import EmptyState from "@/shared/ui/EmptyState.svelte";
  import type { ApiClient } from "@/shared/api/client";
  import { isFailedWithoutData } from "@/shared/api/query-state";
  import {
    exchangeRatesQuery,
    manualAssetsQuery,
    netWorthHistoryQuery,
  } from "@/data/assets/queries";
  import {
    bankRangeQuery,
    bankTransactionsByIdsQuery,
    creditCardBillsQuery,
  } from "@/data/bank/queries";
  import type { ConnectorId } from "@/data/connectors/types";
  import {
    getActionableSyncJobs,
    getHealthySyncJobs,
    getPendingSyncJobs,
  } from "@/data/connectors/sync-status";
  import { investmentsQuery } from "@/data/investments/queries";
  import {
    invoiceTransactionMappingsQuery,
    invoiceMatchingRulesQuery,
    invoicesRangeQuery,
  } from "@/data/invoices/queries";
  import { recurringExpensesQuery } from "@/data/activity/queries";
  import { calculateMonthlyActivityTotals } from "@/data/activity/monthly-totals";
  import { missingLinkedTransactionIds } from "@/data/activity/matching";
  import type { View } from "@/app/types";
  import { moneyState } from "@/shared/state/money-visibility.svelte";
  import { recentMonthRange, monthRangeEndingAt } from "@/shared/date-range";
  import {
    formatCurrency,
    formatDate,
    formatDateTime,
    rateMap,
  } from "@/shared/format/financial";
  import LatestSyncReportCard from "./components/LatestSyncReportCard.svelte";
  import {
    PAYMENT_REMINDER_DAYS,
    collectPaymentReminders,
    describeDueDay,
  } from "@taiwan-fin-hub/shared";
  import type { PaymentReminder } from "@taiwan-fin-hub/shared";

  type NetWorthChartModule =
    typeof import("./components/NetWorthHistoryChart.svelte");
  let chartPromiseCache: Promise<NetWorthChartModule> | undefined;
  function loadNetWorthChart() {
    if (!chartPromiseCache) {
      chartPromiseCache =
        import("./components/NetWorthHistoryChart.svelte").catch((error) => {
          chartPromiseCache = undefined;
          throw error;
        });
    }
    return chartPromiseCache;
  }
  const chartPromise = $derived.by(() => loadNetWorthChart());
  function retryChart() {
    window.location.reload();
  }

  const insightColors = {
    coral: "text-red-700 dark:text-red-400",
    amber: "text-amber-700",
    steel: "text-steel",
  };
  const insightIcons = {
    sync: RefreshCw,
    card: CreditCard,
    cashflow: ChartNoAxesCombined,
  };

  interface OverviewInsight {
    id: string;
    title: string;
    detail: string;
    tone: keyof typeof insightColors;
    icon: keyof typeof insightIcons;
    /** 未提供時只顯示、不可點擊。 */
    view?: View;
    connectorId?: ConnectorId;
    /** 多筆繳款提醒時，在原地展開列出每一筆。 */
    reminders?: PaymentReminder[];
    /** 扣款帳戶餘額足夠而隱藏的繳款筆數，展開時附註。 */
    coveredCount?: number;
  }

  let {
    api,
    navigate,
    openRecurring,
    openActivity,
    openAsset,
  }: {
    api: ApiClient;
    navigate: (view: View, connectorId?: ConnectorId) => void;
    openAsset: (section: AssetSection) => void;
    openRecurring: () => void;
    openActivity: (
      entry: "income" | "expense" | "analysis",
      month: string,
      category?: string,
    ) => void;
  } = $props();
  const recurring = createQuery(() => recurringExpensesQuery(() => api));
  const recurringSummary = $derived(recurring.data);
  const upcoming = $derived(
    recurringSummary?.active.find(
      (item) => item.next >= recurringSummary.today,
    ),
  );

  const sync = createAssetSync(() => api);
  const { jobs, latestSyncReport } = sync;
  const today = $derived(sync.today);
  const comparisonRange = $derived(monthRangeEndingAt(today.slice(0, 7), 2));
  const monthlyBank = createQuery(() =>
    bankRangeQuery(() => api, comparisonRange),
  );
  const investments = createQuery(() => investmentsQuery(() => api));
  const monthlyInvoices = createQuery(() =>
    invoicesRangeQuery(() => api, comparisonRange),
  );
  const invoiceMappings = createQuery(() =>
    invoiceTransactionMappingsQuery(() => api, comparisonRange),
  );
  const invoiceRules = createQuery(() => invoiceMatchingRulesQuery(() => api));
  // 區間內發票連結到區間外的刷卡時，補讀那筆交易配對，避免發票重複計入支出。
  const linkedTransactions = createQuery(() =>
    bankTransactionsByIdsQuery(
      () => api,
      monthlyBank.data && monthlyInvoices.data && invoiceMappings.data
        ? missingLinkedTransactionIds(
            monthlyBank.data.transactions,
            monthlyInvoices.data,
            invoiceMappings.data,
          )
        : [],
    ),
  );
  const manualAssets = createQuery(() => manualAssetsQuery(() => api));
  const rates = createQuery(() => exchangeRatesQuery(() => api));
  const history = createQuery(() => netWorthHistoryQuery(() => api));
  // 本月到期的帳單通常屬於上一或上上期別。
  const reminderBills = createQuery(() =>
    creditCardBillsQuery(() => api, recentMonthRange(3)),
  );

  const bankData = $derived(
    monthlyBank.data ?? { accounts: [], transactions: [] },
  );
  const rateValues = $derived(rateMap(rates.data));
  const summary = $derived(
    calculateNetWorth({
      bank: bankData,
      investments: investments.data ?? [],
      manualAssets: manualAssets.data ?? [],
      rates: rates.data,
    }),
  );
  const cardDebt = $derived(summary.cardDebt);
  const depositTotal = $derived(summary.bankTotal);
  const monthlyTotals = $derived(
    calculateMonthlyActivityTotals(
      today,
      bankData,
      monthlyInvoices.data ?? [],
      invoiceMappings.data ?? [],
      rateValues,
      linkedTransactions.data,
      invoiceRules.data,
    ),
  );
  const monthlyIncome = $derived(monthlyTotals.income);
  const monthlyExpense = $derived(monthlyTotals.expense);
  const monthlyNet = $derived(monthlyTotals.net);
  let expensesExpanded = $state(false);
  const expenses = $derived(monthlyTotals.expenses);
  const visibleExpenses = $derived(
    expensesExpanded ? expenses : expenses.slice(0, 3),
  );
  const largestIncrease = $derived.by(() => {
    let largest: (typeof expenses)[number] | undefined;
    for (const row of expenses) {
      if (
        row.delta !== null &&
        Math.round(row.delta) > 0 &&
        row.delta > (largest?.delta ?? 0)
      )
        largest = row;
    }
    return largest;
  });
  const comparisonNote = $derived(
    monthlyTotals.missingCurrentRate
      ? "本月缺少匯率，僅列可換算金額，暫不比較。"
      : monthlyTotals.missingPreviousRate
        ? "上月同期缺少匯率，暫不比較。"
        : !monthlyTotals.previous
          ? "上月同期無紀錄"
          : "",
  );
  const canCompare = $derived(!moneyState.hidden && !comparisonNote);
  const showCategoryChanges = $derived(expensesExpanded && canCompare);
  function changeText(delta: number, base?: number) {
    if (Math.round(Math.abs(delta)) === 0) return "持平";
    if (base !== undefined) {
      if (base <= 0) return "—";
      return `${delta > 0 ? "↑" : "↓"} ${((Math.abs(delta) / base) * 100).toFixed(1)}%`;
    }
    return `${delta > 0 ? "增加" : "減少"} ${formatCurrency(Math.abs(delta))}`;
  }
  function changeColor(delta: number, expense: boolean) {
    if (Math.round(Math.abs(delta)) === 0) return "text-subtle";
    return delta > 0 === expense ? "text-coral" : "text-moss";
  }
  const syncJobsReady = $derived(jobs.data !== undefined);
  const syncJobRows = $derived(jobs.data ?? []);
  const unhealthy = $derived(getActionableSyncJobs(syncJobRows));
  const pendingSyncJobs = $derived(getPendingSyncJobs(syncJobRows));
  const configuredSyncJobs = $derived(sync.configuredSyncJobs);
  const healthySyncJobs = $derived(getHealthySyncJobs(syncJobRows));
  const staleJobs = $derived(
    syncJobsReady
      ? configuredSyncJobs.filter(
          (job) =>
            job.enabled &&
            !job.running &&
            !unhealthy.some((unhealthyJob) => unhealthyJob.id === job.id) &&
            Boolean(job.lastSuccessAt) &&
            Date.now() - new Date(job.lastSuccessAt!).getTime() >
              48 * 60 * 60 * 1000,
        )
      : [],
  );
  const sourceCount = $derived(configuredSyncJobs.length);
  const healthyCount = $derived(healthySyncJobs.length);
  const paymentSummary = $derived(
    reminderBills.isPending
      ? { reminders: [], covered: [] }
      : collectPaymentReminders(
          bankData.accounts,
          reminderBills.data ?? [],
          new Date(),
          rateValues,
        ),
  );
  const paymentReminders = $derived(paymentSummary.reminders);
  const coveredPayments = $derived(paymentSummary.covered.length);

  function isUrgentReminder(reminder: PaymentReminder) {
    return (
      reminder.state === "overdue" ||
      reminder.state === "collection_failed" ||
      reminder.state === "insufficient_funds"
    );
  }

  function reminderAmount(reminder: PaymentReminder) {
    return reminder.amount != null
      ? formatCurrency(reminder.amount, reminder.currency)
      : null;
  }

  function reminderText(reminder: PaymentReminder) {
    const amount = reminderAmount(reminder);
    const dueDate = reminder.dueDate
      ? `期限 ${formatDate(reminder.dueDate)}`
      : null;
    const join = (...parts: (string | null)[]) =>
      parts.filter(Boolean).join(" · ");
    const headline = (suffix: string) =>
      amount
        ? `${reminder.name} ${amount}，${suffix}`
        : `${reminder.name} ${suffix}`;
    if (reminder.state === "insufficient_funds")
      return {
        title: insufficientText(reminder),
        detail: join(
          amount ? `扣繳${reminder.name} ${amount}` : `扣繳${reminder.name}`,
          describeDueDay(reminder),
        ),
      };
    if (reminder.state === "collection_failed")
      return {
        title: `${reminder.name}扣款未完成`,
        detail: join(
          amount ? `本期應繳 ${amount}` : null,
          "請確認扣款帳戶餘額",
        ),
      };
    if (reminder.state === "overdue")
      return {
        title: headline("已過繳款期限"),
        detail: join(dueDate, "請確認是否已繳款"),
      };
    if (reminder.state === "due")
      return {
        title: headline(describeDueDay(reminder)),
        detail: join(dueDate, "帳單待繳"),
      };
    if (reminder.kind === "loan")
      return {
        title: headline(describeDueDay(reminder)),
        detail: join(dueDate, "請確認扣款帳戶餘額充足"),
      };
    return {
      title: `${reminder.name}繳款期限將至，請確認`,
      detail: join(
        amount,
        describeDueDay(reminder),
        reminder.asOfAt
          ? `資料更新於 ${formatDateTime(reminder.asOfAt)}`
          : "尚未取得更新時間",
      ),
    };
  }

  function insufficientText(reminder: PaymentReminder) {
    const shortfall =
      reminder.shortfall != null
        ? `，差 ${formatCurrency(
            reminder.shortfall,
            reminder.paymentAccount?.currency ?? reminder.currency,
          )}`
        : "";
    return `${reminder.paymentAccount?.name ?? "扣款帳戶"} 餘額可能不足${shortfall}`;
  }

  function reminderRowStatus(reminder: PaymentReminder) {
    const day = describeDueDay(reminder);
    const status =
      reminder.state === "insufficient_funds"
        ? `${reminder.paymentAccount?.institution ?? "扣款帳戶"}餘額可能不足`
        : reminder.state === "collection_failed"
          ? "扣款未完成"
          : reminder.state === "overdue"
            ? "請確認是否已繳款"
            : reminder.state === "due"
              ? "待繳"
              : reminder.kind === "loan"
                ? "請確認扣款帳戶餘額"
                : "請確認繳款狀態";
    return day ? `${day} · ${status}` : status;
  }

  function paymentInsight(
    reminders: PaymentReminder[],
    coveredCount: number,
  ): OverviewInsight {
    const needsAttention = reminders.some(isUrgentReminder);
    const base = {
      id: "payment-due",
      tone: needsAttention ? ("coral" as const) : ("amber" as const),
      icon: "card" as const,
    };
    const coveredNote =
      coveredCount > 0 ? `另有 ${coveredCount} 筆扣款帳戶餘額足夠` : null;
    if (reminders.length === 1) {
      const text = reminderText(reminders[0]!);
      return {
        ...base,
        title: text.title,
        detail: coveredNote ? `${text.detail} · ${coveredNote}` : text.detail,
      };
    }
    const currencies = new Set(reminders.map((item) => item.currency));
    const total =
      currencies.size === 1 && reminders.every((item) => item.amount != null)
        ? formatCurrency(
            reminders.reduce((sum, item) => sum + item.amount!, 0),
            reminders[0]!.currency,
          )
        : null;
    return {
      ...base,
      title: `${needsAttention ? `${reminders.length} 筆應繳款需要留意` : `${PAYMENT_REMINDER_DAYS} 天內有 ${reminders.length} 筆應繳款`}${total ? `，合計 ${total}` : ""}`,
      detail: needsAttention
        ? reminderText(reminders[0]!).title
        : `最近：${reminderText(reminders[0]!).title}`,
      reminders,
      coveredCount,
    };
  }

  const insights = $derived.by(() => {
    const items: OverviewInsight[] = [];

    if (paymentReminders.length > 0)
      items.push(paymentInsight(paymentReminders, coveredPayments));

    if (!syncJobsReady && jobs.isError) {
      items.push({
        id: "sync-status-unavailable",
        title: "無法載入同步狀態",
        detail: "目前無法確認資料來源狀態，請稍後再試",
        tone: "coral",
        icon: "sync",
        view: "data-sources",
      });
    } else if (syncJobsReady && sourceCount === 0) {
      items.push({
        id: "sync-unconfigured",
        title: "尚未設定資料來源",
        detail: "前往資料來源設定連接器後即可開始同步",
        tone: "steel",
        icon: "sync",
        view: "data-sources",
      });
    } else if (unhealthy.length > 0) {
      items.push({
        id: "sync",
        title: `${unhealthy.length} 個資料來源需要處理`,
        detail: pendingSyncJobs.length
          ? `目前 ${healthyCount} 個來源正常，${pendingSyncJobs.length} 個等待首次同步`
          : `目前 ${healthyCount} / ${sourceCount} 個來源正常`,
        tone: "coral",
        icon: "sync",
        view: "data-sources",
        connectorId: unhealthy[0]?.connectorId,
      });
    } else if (pendingSyncJobs.length > 0) {
      items.push({
        id: "sync-pending",
        title: `${pendingSyncJobs.length} 個資料來源等待首次同步`,
        detail: `目前 ${healthyCount} / ${sourceCount} 個來源正常`,
        tone: "amber",
        icon: "sync",
        view: "data-sources",
        connectorId: pendingSyncJobs[0]?.connectorId,
      });
    }

    if (staleJobs.length > 0) {
      items.push({
        id: "stale-sync",
        title: `${staleJobs.length} 個資料來源超過 48 小時未更新`,
        detail: "重新同步以取得最新的資產與活動資料",
        tone: "amber",
        icon: "sync",
        view: "data-sources",
        connectorId: staleJobs[0]?.connectorId,
      });
    }

    if (monthlyNet < 0) {
      items.push({
        id: "negative-cashflow",
        title: `本月支出高於收入 ${formatCurrency(Math.abs(monthlyNet))}`,
        detail: "查看活動分類，確認主要支出來源",
        tone: "steel",
        icon: "cashflow",
        view: "activity",
      });
    }

    const highCardDebt =
      cardDebt > 0 &&
      (monthlyIncome > 0
        ? cardDebt > monthlyIncome * 0.5
        : depositTotal > 0 && cardDebt > depositTotal * 0.2);

    if (highCardDebt) {
      items.push({
        id: "high-card-debt",
        title: `信用卡負債已達 ${formatCurrency(cardDebt)}`,
        detail:
          monthlyIncome > 0
            ? `約為本月收入的 ${Math.round((cardDebt / monthlyIncome) * 100)}%`
            : "信用卡負債相對可動用存款偏高",
        tone: "coral",
        icon: "card",
        view: "assets",
      });
    }

    return items.slice(0, 2);
  });
  const missingRates = $derived(rates.data ? summary.missingCurrencies : []);
  const loading = $derived(
    monthlyBank.isPending ||
      monthlyInvoices.isPending ||
      invoiceMappings.isPending ||
      invoiceRules.isPending ||
      linkedTransactions.isLoading ||
      investments.isPending ||
      manualAssets.isPending,
  );
  const failed = $derived(
    [
      monthlyBank,
      monthlyInvoices,
      invoiceMappings,
      invoiceRules,
      linkedTransactions,
      investments,
      manualAssets,
    ].some(isFailedWithoutData),
  );
</script>

{#snippet insightBody(insight: OverviewInsight)}
  {@const Icon = insightIcons[insight.icon]}
  <Icon
    class={`size-4 shrink-0 ${insightColors[insight.tone]}`}
    aria-hidden="true"
  />
  <span class="min-w-0 flex-1 text-left"
    ><span class="block text-caption font-medium">{insight.title}</span><span
      class="mt-1 block text-xs text-subtle">{insight.detail}</span
    ></span
  >
{/snippet}

{#if loading}
  <EmptyState title="載入總覽中" body="正在讀取最新紀錄。" />
{:else if failed}
  <EmptyState
    alert
    title="無法載入總覽"
    body="請稍後再試，或確認 Worker API 是否可用。"
  />
{:else}
  <div class="grid min-w-0 gap-6 md:gap-8">
    {#if missingRates.length}
      <div
        class="flex items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800"
      >
        <span
          >資產含外幣（{missingRates.join("、")}）尚未設定匯率，TWD
          總額可能不準確。</span
        >
        <button
          class="shrink-0 font-semibold underline underline-offset-2"
          onclick={() => navigate("settings")}>前往設定</button
        >
      </div>
    {/if}

    <NetWorthSummary
      {openAsset}
      {summary}
      today={sync.today}
      latestAssetSync={sync.latestAssetSync}
      baseline={rates.data
        ? sync.latestSyncReport.data?.previousMonthNetWorth
        : undefined}
    />

    {#if insights.length}
      <section
        class="min-w-0 border-t border-ink/10 pt-5"
        aria-labelledby="overview-insights"
      >
        <div class="flex flex-col gap-2 md:flex-row md:items-start md:gap-6">
          <h2
            id="overview-insights"
            class="shrink-0 text-caption font-medium text-subtle md:flex md:min-h-11 md:items-center md:py-1"
          >
            值得留意
          </h2>
          <div
            class="grid min-w-0 flex-1 gap-x-8 gap-y-2 lg:grid-cols-2 lg:items-start"
          >
            {#each insights as insight (insight.id)}
              {#if insight.reminders}
                <details class="group min-w-0">
                  <summary
                    class="flex min-h-11 min-w-0 cursor-pointer list-none items-center gap-3 rounded-sm py-1 transition hover:bg-ink/3 marker:content-none"
                  >
                    {@render insightBody(insight)}
                    <ChevronDown
                      class="size-3.5 shrink-0 text-subtle transition group-open:rotate-180"
                    />
                  </summary>
                  <ul class="mt-1 grid pl-7">
                    {#each insight.reminders as reminder (reminder.accountId)}
                      {@const urgent = isUrgentReminder(reminder)}
                      <li
                        class="flex items-start justify-between gap-3 border-b border-ink/8 py-2 last:border-b-0"
                      >
                        <span class="min-w-0"
                          ><span class="block truncate text-caption font-medium"
                            >{reminder.name}</span
                          ><span
                            class={`mt-0.5 block text-xs ${urgent ? "text-coral" : "text-subtle"}`}
                            >{reminderRowStatus(reminder)}</span
                          ></span
                        >
                        <span
                          class="shrink-0 text-caption font-medium tabular-nums"
                          >{reminderAmount(reminder) ?? "金額未提供"}</span
                        >
                      </li>
                    {/each}
                    {#if insight.coveredCount}
                      <li class="py-2 text-xs text-subtle">
                        另有 {insight.coveredCount} 筆扣款帳戶餘額足夠，未列出
                      </li>
                    {/if}
                  </ul>
                </details>
              {:else if insight.view}
                {@const view = insight.view}
                <button
                  class="group flex min-h-11 min-w-0 items-center gap-3 rounded-sm py-1 text-left transition hover:bg-ink/3"
                  onclick={() => navigate(view, insight.connectorId)}
                >
                  {@render insightBody(insight)}
                  <ChevronRight
                    class="size-3.5 shrink-0 text-subtle transition group-hover:translate-x-0.5"
                  />
                </button>
              {:else}
                <div class="flex min-h-11 min-w-0 items-center gap-3 py-1">
                  {@render insightBody(insight)}
                </div>
              {/if}
            {/each}
          </div>
        </div>
      </section>
    {/if}

    <div
      class="grid min-w-0 items-start gap-6 md:gap-8 lg:grid-cols-[minmax(0,3fr)_minmax(24rem,2fr)]"
    >
      <div class="min-w-0 border-t border-ink/10 pt-5">
        {#await chartPromise}
          <div
            class="flex h-[300px] items-center justify-center rounded-xl border border-ink/8 bg-paper text-sm text-subtle"
          >
            載入資產走勢圖中…
          </div>
        {:then chartModule}
          {@const NetWorthHistoryChart = chartModule.default}
          <NetWorthHistoryChart
            data={history.data ?? []}
            loading={history.isPending}
          />
        {:catch}
          <div
            class="flex h-[300px] flex-col items-center justify-center gap-3 rounded-xl border border-ink/8 bg-paper text-center"
            role="alert"
          >
            <p class="text-sm text-subtle">無法載入資產走勢圖。</p>
            <Button size="sm" variant="outline" onclick={retryChart}
              >重新載入</Button
            >
          </div>
        {/await}
      </div>

      <section
        class="min-w-0 border-t border-ink/10 pt-5"
        aria-label="本月收支"
      >
        <div class="flex flex-wrap items-start justify-between gap-2">
          <h2 class="text-base font-semibold leading-9">本月收支</h2>
          <Button variant="ghost" size="sm" onclick={() => navigate("activity")}
            >查看活動 →</Button
          >
        </div>
        {#if !moneyState.hidden && comparisonNote}
          <p
            class="mt-1 text-caption {monthlyTotals.missingCurrentRate ||
            monthlyTotals.missingPreviousRate
              ? 'text-coral'
              : 'text-subtle'}"
          >
            {comparisonNote}
          </p>
        {/if}
        {#snippet metric(
          entry: "income" | "expense" | "analysis",
          label: string,
          amount: string,
          color: string,
        )}
          <button
            type="button"
            class="group min-w-0 rounded-lg p-2 text-left transition-colors hover:bg-ink/5 active:bg-ink/10"
            onclick={() => openActivity(entry, today.slice(0, 7))}
          >
            <span class="flex items-center gap-1 text-sm font-medium text-ink">
              {label}<span class="sr-only"
                >{entry === "analysis"
                  ? "，查看現金流趨勢"
                  : "，查看本月明細"}</span
              >
              <ChevronRight
                class="size-4 text-subtle group-hover:text-steel"
                aria-hidden="true"
              />
            </span>
            <span
              class="mt-2 block break-all text-lg font-semibold tracking-tight tabular-nums md:text-2xl lg:text-xl {color}"
              >{amount}</span
            >
            {#if entry !== "analysis" && monthlyTotals.previous && canCompare}
              {@const base = monthlyTotals.previous[entry]}
              {@const delta = monthlyTotals.elapsed[entry] - base}
              <span
                class="mt-1 block text-caption font-medium tabular-nums {changeColor(
                  delta,
                  entry === 'expense',
                )}"
                >{changeText(delta, base)}
                <span class="font-normal text-subtle">較上月同期</span></span
              >
            {/if}
          </button>
        {/snippet}
        <div
          class="-mx-2 mt-3 grid grid-cols-2 items-start gap-1 md:grid-cols-4 md:gap-2 lg:grid-cols-2"
        >
          {@render metric(
            "income",
            "收入",
            formatCurrency(monthlyIncome),
            "text-moss",
          )}
          {@render metric(
            "expense",
            "支出",
            formatCurrency(monthlyExpense),
            "text-coral",
          )}
          {@render metric(
            "analysis",
            "淨流入",
            (monthlyNet > 0 && !moneyState.hidden ? "+" : "") +
              formatCurrency(monthlyNet),
            monthlyNet >= 0 ? "text-moss" : "text-coral",
          )}
          <div class="min-w-0 p-2">
            <p class="text-sm font-medium">儲蓄率</p>
            <p
              class="mt-2 text-lg font-semibold tracking-tight tabular-nums md:text-2xl lg:text-xl {moneyState.hidden ||
              monthlyTotals.savingsRate === null
                ? 'text-subtle'
                : monthlyNet < 0
                  ? 'text-coral'
                  : 'text-moss'}"
            >
              {moneyState.hidden
                ? "••••"
                : monthlyTotals.savingsRate === null
                  ? "—"
                  : monthlyTotals.savingsRate.toFixed(1) + "%"}
            </p>
          </div>
        </div>
        {#if expenses.length}
          <div class="mt-4 border-t border-ink/8 pt-4">
            <div class="mb-1 flex items-center justify-between gap-2">
              <h3 class="text-sm font-semibold">主要支出分類</h3>
              {#if showCategoryChanges}
                <span class="text-caption text-subtle">較上月同期</span>
              {/if}
            </div>
            <div
              class="-mx-2 grid grid-cols-[fit-content(32%)_minmax(0,1fr)_auto_auto] gap-x-2"
            >
              {#each visibleExpenses as row (row.category)}
                <button
                  type="button"
                  class="group col-span-full grid min-h-11 grid-cols-subgrid items-center rounded-lg px-2 py-2 text-sm hover:bg-ink/5 active:bg-ink/10"
                  onclick={() =>
                    openActivity("expense", today.slice(0, 7), row.category)}
                >
                  <span class="truncate text-left font-medium"
                    >{row.category}</span
                  >
                  <span aria-hidden="true" class="min-w-0">
                    {#if !moneyState.hidden}
                      <span
                        class="block h-1.5 overflow-hidden rounded-full bg-ink/8"
                      >
                        <span
                          class="block h-full rounded-full bg-coral"
                          style:width={row.percentage + "%"}
                        ></span>
                      </span>
                    {/if}
                  </span>
                  <span class="text-right tabular-nums">
                    <span class="block font-semibold"
                      >{formatCurrency(row.amount)}</span
                    >
                    {#if showCategoryChanges && row.delta !== null}
                      <span
                        class="mt-1 block text-caption {changeColor(
                          row.delta,
                          true,
                        )}"
                      >
                        {changeText(row.delta)}
                      </span>
                    {/if}
                  </span>
                  <ChevronRight
                    class="size-4 shrink-0 text-subtle group-hover:text-steel"
                    aria-hidden="true"
                  />
                </button>
              {/each}
            </div>
            {#if showCategoryChanges && largestIncrease && largestIncrease.delta !== null}
              <p class="mt-1 text-caption text-subtle">
                同期增加最多 · {largestIncrease.category}
                <span class="font-medium text-coral"
                  >+{formatCurrency(largestIncrease.delta)}</span
                >
              </p>
            {/if}
            {#if expenses.length > 3 || canCompare}
              <button
                type="button"
                class="flex min-h-11 w-full items-center justify-center gap-1 text-sm font-medium text-steel"
                aria-expanded={expensesExpanded}
                onclick={() => (expensesExpanded = !expensesExpanded)}
              >
                {expensesExpanded
                  ? "收合分類"
                  : expenses.length > 3
                    ? `查看全部 ${expenses.length} 個分類`
                    : "查看分類比較"}
                <ChevronDown
                  class="size-4 {expensesExpanded ? 'rotate-180' : ''}"
                  aria-hidden="true"
                />
              </button>
            {/if}
          </div>
        {/if}
      </section>
    </div>
    <button
      type="button"
      onclick={openRecurring}
      class="group grid min-w-0 grid-cols-2 gap-x-4 gap-y-3 rounded-2xl border border-ink/10 bg-card p-4 text-left transition hover:border-steel/50 md:grid-cols-[auto_auto_auto_minmax(0,1fr)_auto] md:items-center md:gap-x-8 md:px-6"
    >
      <span
        class="col-span-2 flex items-center gap-2 font-semibold md:col-span-1"
        ><Repeat2 class="size-5 text-steel" />定期支出<ChevronRight
          class="ml-auto size-4 text-subtle md:hidden"
        /></span
      >
      {#if recurringSummary?.active.length}
        <span class="grid gap-1 text-caption text-subtle"
          >每月平均<strong
            class="break-all text-base font-semibold tabular-nums text-ink"
            >{formatCurrency(recurringSummary.monthly)}</strong
          ></span
        >
        <span class="grid gap-1 text-caption text-subtle"
          >本月待扣<strong
            class="break-all text-base font-semibold tabular-nums text-ink"
            >{formatCurrency(recurringSummary.remaining)}</strong
          ></span
        >
        <span
          class="col-span-2 flex min-w-0 items-center gap-2 border-t border-ink/10 pt-3 text-sm md:col-span-1 md:grid md:gap-1 md:border-l md:border-t-0 md:pl-6 md:pt-0"
        >
          <span class="shrink-0 text-caption text-subtle">下次扣款</span>
          {#if upcoming}
            <span class="truncate"
              ><time
                class="mr-2 font-medium tabular-nums text-steel"
                datetime={upcoming.next}
                >{(upcoming.next.slice(0, 4) ===
                recurringSummary.today.slice(0, 4)
                  ? upcoming.next.slice(5)
                  : upcoming.next
                ).replaceAll("-", "/")}</time
              >{recurringSummary.preferences[upcoming.key]?.name ||
                upcoming.name}</span
            >
          {:else}尚無預計扣款{/if}
        </span>
      {:else}
        <span class="col-span-2 text-sm text-subtle md:col-span-3"
          >{recurring.isPending
            ? "載入中…"
            : recurring.isError
              ? "暫時無法取得摘要，點此查看"
              : "尚無追蹤項目，點此新增或查看"}</span
        >
      {/if}
      <ChevronRight
        class="hidden size-5 text-subtle transition group-hover:translate-x-0.5 md:block"
      />
      {#if recurringSummary?.missing.length}<span
          class="col-span-full text-caption text-subtle"
          >合計未包含缺少匯率的項目</span
        >{/if}
    </button>
    <LatestSyncReportCard
      {api}
      report={latestSyncReport.data}
      loading={latestSyncReport.isPending}
    />
  </div>
{/if}
