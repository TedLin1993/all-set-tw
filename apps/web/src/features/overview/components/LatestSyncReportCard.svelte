<script lang="ts">
  import type { ApiClient } from "@/shared/api/client";
  import { createQuery } from "@tanstack/svelte-query";
  import SyncActivityDetails from "./SyncActivityDetails.svelte";
  import {
    ChevronDown,
    ChevronRight,
    CircleCheckBig,
    RefreshCw,
    TriangleAlert,
  } from "@lucide/svelte";
  import {
    connectorCatalog,
    compareConnectorOrder,
    syncOutageLabel,
    type ConnectorId,
    type ScheduledSyncReport,
  } from "@taiwan-fin-hub/shared";
  import { syncReportActivitiesQuery } from "@/data/sync-reports/queries";
  import { formatCurrency, formatDateTime } from "@/shared/format/financial";
  import {
    financialChangeUnavailableMessage,
    financialChangeScopeMessage,
    signedFinancialChange,
    syncReportStatusPresentation,
    syncReportRecoveryMessage,
  } from "../model/sync-report";

  let {
    report,
    api,
    openConnector,
    loading = false,
  }: {
    report: ScheduledSyncReport | null | undefined;
    api: ApiClient;
    openConnector: (id: ConnectorId) => void;
    loading?: boolean;
  } = $props();

  const presentation = $derived(
    report ? syncReportStatusPresentation(report) : null,
  );
  const unavailableMessage = $derived(
    report
      ? financialChangeUnavailableMessage(
          report.financialChangeUnavailableReason,
        )
      : null,
  );
  const financialChangeScope = $derived(
    report ? financialChangeScopeMessage(report) : null,
  );
  const recoveryMessage = $derived(
    report ? syncReportRecoveryMessage(report) : null,
  );
  // API 依 job id 字母排序；改用與資料來源頁相同的 catalog 順序。
  const orderedSources = $derived(
    [...(report?.sources ?? [])].sort((left, right) =>
      compareConnectorOrder(left.connectorId, right.connectorId),
    ),
  );
  const newRecordItems = $derived(
    report
      ? [
          { label: "交易", value: report.newRecords.bankTransactions },
          { label: "發票", value: report.newRecords.invoices },
          {
            label: "投資交易",
            value: report.newRecords.investmentTransactions,
          },
        ]
      : [],
  );
  const financialItems = $derived(
    report?.financialChange
      ? [
          {
            label: "資產",
            value: report.financialChange.assets,
            positiveChangeIsFavorable: true,
          },
          {
            label: "信用卡負債",
            value: report.financialChange.creditCardDebt,
            positiveChangeIsFavorable: false,
          },
          {
            label: "貸款負債",
            value: report.financialChange.loanDebt,
            positiveChangeIsFavorable: false,
          },
          {
            label: "淨資產",
            value: report.financialChange.netWorth,
            positiveChangeIsFavorable: true,
          },
        ]
      : [],
  );
  const issues = $derived(
    orderedSources.filter((source) => source.status !== "success"),
  );
  const shortTime = new Intl.DateTimeFormat("zh-TW", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  // 同一批次重新讀取時保留操作，換批次或手動修復後依新狀態決定是否展開。
  const reportKey = $derived(
    `${report?.id}:${report?.status}:${report?.recoveredAt}`,
  );
  let selection = $state<{
    key: string;
    view: "closed" | "summary" | "sources";
  }>();
  const view = $derived(
    selection?.key === reportKey
      ? selection.view
      : presentation?.tone === "warning"
        ? "summary"
        : "closed",
  );
  const sourcesOpen = $derived(view === "sources");
  const activities = createQuery(() =>
    syncReportActivitiesQuery(
      () => api,
      report?.id ?? "",
      Boolean(report?.id) && sourcesOpen,
    ),
  );

  function formatFinancialChange(value: number) {
    const amount = formatCurrency(Math.abs(value));
    if (amount.includes("•")) return amount;
    return `${signedFinancialChange(value).sign}${amount}`;
  }

  function sourceStatusLabel({
    status,
    errorCode,
  }: ScheduledSyncReport["sources"][number]) {
    if (status === "success") return "完成";
    if (status === "needs_user_action") return "需要處理";
    return syncOutageLabel(errorCode) ?? "失敗";
  }

  function sourceNewRecordSummary(
    source: ScheduledSyncReport["sources"][number],
  ) {
    const counts = [
      source.newRecords.bankTransactions > 0
        ? `交易 ${source.newRecords.bankTransactions}`
        : null,
      source.newRecords.invoices > 0
        ? `發票 ${source.newRecords.invoices}`
        : null,
      source.newRecords.investmentTransactions > 0
        ? `投資交易 ${source.newRecords.investmentTransactions}`
        : null,
    ].filter((item): item is string => item !== null);
    return counts.length > 0 ? `新增 ${counts.join("、")}` : "沒有新增資料";
  }
</script>

{#if loading}
  <div aria-busy="true">
    <div
      class="flex min-h-20 items-center gap-3 border-t border-ink/10 pt-5 text-subtle"
    >
      <RefreshCw class="size-5 animate-spin" />
      <p class="text-sm font-medium">讀取最近同步結果中</p>
    </div>
  </div>
{:else if report && presentation}
  <section aria-label="最近一次排程同步" class="min-w-0 border-t border-ink/10">
    <h2>
      <button
        type="button"
        class="flex min-h-14 w-full items-center gap-2 rounded-md py-2 text-left text-sm hover:bg-ink/3 md:gap-3"
        aria-expanded={view !== "closed"}
        onclick={() =>
          (selection = {
            key: reportKey,
            view: view === "closed" ? "summary" : "closed",
          })}
      >
        {#if presentation.tone === "success"}
          <CircleCheckBig
            class="size-4 shrink-0 text-moss"
            aria-hidden="true"
          />
        {:else}
          <TriangleAlert
            class="size-4 shrink-0 text-amber-700"
            aria-hidden="true"
          />
        {/if}
        <span class="font-semibold"
          ><span class="hidden md:inline">最近一次</span>排程同步</span
        >
        <span
          class="text-caption font-medium {presentation.tone === 'success'
            ? 'text-moss'
            : 'text-amber-700'}"
        >
          <span class="md:hidden"
            >{issues.length ? `${issues.length} 項異常` : "完成"}</span
          >
          <span class="hidden md:inline">{presentation.label}</span>
        </span>
        <span class="hidden text-caption text-subtle lg:inline"
          >{presentation.description}</span
        >
        <time
          class="ml-auto shrink-0 text-xs tabular-nums text-subtle md:text-caption"
          datetime={report.completedAt}
        >
          <span class="md:hidden"
            >{shortTime.format(new Date(report.completedAt))}</span
          >
          <span class="hidden md:inline"
            >{formatDateTime(report.completedAt)}</span
          >
        </time>
        <ChevronDown
          class="size-4 shrink-0 text-subtle transition-transform {view !==
          'closed'
            ? 'rotate-180'
            : ''}"
          aria-hidden="true"
        />
      </button>
    </h2>
    {#if view !== "closed"}
      <div class="grid gap-5 pt-1">
        <div
          class="grid gap-1 text-caption text-subtle {recoveryMessage ||
          issues.length
            ? ''
            : 'lg:hidden'}"
        >
          <p class="lg:hidden">{presentation.description}</p>
          {#if recoveryMessage}
            <p class="font-medium text-moss">
              已於 {formatDateTime(recoveryMessage)} 手動{report.status ===
              "success"
                ? "補齊"
                : "更新部分來源"}
            </p>
          {/if}
          {#if issues.length}
            <ul
              aria-label="未更新的資料來源"
              class="mt-2 grid gap-2 md:mt-0 md:grid-cols-2"
            >
              {#each issues as source (source.connectorId)}
                <li class="min-w-0">
                  <button
                    type="button"
                    class="group flex min-h-14 w-full items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition hover:border-ink/20 hover:bg-muted/50"
                    onclick={() => openConnector(source.connectorId)}
                  >
                    <span
                      class="flex size-8 shrink-0 items-center justify-center rounded-lg bg-amber-50 text-amber-700"
                    >
                      <TriangleAlert class="size-4" aria-hidden="true" />
                    </span>
                    <span class="min-w-0 flex-1">
                      <span
                        class="block truncate text-caption font-semibold text-ink"
                        >{connectorCatalog[source.connectorId].title}</span
                      >
                      <span class="mt-0.5 block text-xs text-subtle"
                        >{source.status === "needs_user_action"
                          ? "需要處理後才能繼續同步"
                          : `${syncOutageLabel(source.errorCode) ?? "同步失敗"}，沿用上次資料`}</span
                      >
                    </span>
                    <span
                      class="flex shrink-0 items-center gap-1 text-xs font-semibold text-steel"
                    >
                      {source.status === "needs_user_action"
                        ? "前往處理"
                        : "查看原因"}
                      <ChevronRight
                        class="size-3.5 transition group-hover:translate-x-0.5"
                        aria-hidden="true"
                      />
                    </span>
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
        </div>

        <div
          class="grid gap-5 md:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]"
        >
          <div class="min-w-0 py-1">
            <p class="text-caption font-semibold text-subtle">新增資料</p>
            <div class="mt-3 grid grid-cols-3 gap-2">
              {#each newRecordItems as item (item.label)}
                <div class="min-w-0">
                  <p class="text-lg font-medium tabular-nums">{item.value}</p>
                  <p class="mt-1 truncate text-xs text-subtle">
                    {item.label}
                  </p>
                </div>
              {/each}
            </div>
          </div>

          {#if report.financialChange}
            <div
              class="min-w-0 border-t border-ink/8 pt-4 md:border-t-0 md:border-l md:pl-6 md:pt-1"
            >
              <p class="text-caption font-semibold text-subtle">同步後變化</p>
              {#if financialChangeScope}
                <p class="mt-1 text-xs leading-relaxed text-amber-800">
                  {financialChangeScope}
                </p>
              {/if}
              <div class="mt-3 grid gap-2 sm:grid-cols-3">
                {#each financialItems as item (item.label)}
                  {@const change = signedFinancialChange(
                    item.value,
                    item.positiveChangeIsFavorable,
                  )}
                  <div
                    class="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-3 sm:block"
                  >
                    <p
                      class={`col-start-2 row-start-1 whitespace-nowrap text-right text-base font-medium tabular-nums sm:text-left sm:text-lg ${change.tone === "positive" ? "text-moss" : change.tone === "negative" ? "text-coral" : "text-ink"}`}
                    >
                      {formatFinancialChange(item.value)}
                    </p>
                    <p
                      class="col-start-1 row-start-1 truncate text-xs text-subtle sm:mt-1"
                    >
                      {item.label}
                    </p>
                  </div>
                {/each}
              </div>
            </div>
          {:else if unavailableMessage}
            <div
              class="flex items-center gap-3 rounded-xl border border-amber-200 bg-amber-50/70 p-4 text-amber-900"
            >
              <TriangleAlert class="size-5 shrink-0" />
              <p class="text-caption font-medium leading-relaxed">
                {unavailableMessage}
              </p>
            </div>
          {/if}
        </div>

        {#if report.sources.length > 0}
          <div class="border-t border-border/70">
            <button
              type="button"
              aria-expanded={sourcesOpen}
              class="flex min-h-11 w-full items-center justify-between text-caption font-semibold text-steel"
              onclick={() =>
                (selection = {
                  key: reportKey,
                  view: sourcesOpen ? "summary" : "sources",
                })}
            >
              {sourcesOpen ? "收合各資料來源" : "查看各資料來源"}
              <ChevronDown
                class="size-4 transition-transform {sourcesOpen
                  ? 'rotate-180'
                  : ''}"
                aria-hidden="true"
              />
            </button>
            {#if sourcesOpen}
              <div class="mt-3 grid gap-2">
                {#each orderedSources as source (`${report.id}:${source.connectorId}`)}
                  <div class="border-b border-ink/8 py-3 last:border-b-0">
                    <div
                      class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1"
                    >
                      <div class="min-w-0">
                        <p class="truncate text-caption font-semibold">
                          {connectorCatalog[source.connectorId].title}
                        </p>
                        <p class="mt-0.5 text-xs text-subtle">
                          {sourceNewRecordSummary(source)}
                        </p>
                      </div>
                      <span
                        class={`text-caption font-semibold ${source.status === "success" ? "text-moss" : "text-amber-700"}`}
                      >
                        {sourceStatusLabel(source)}
                      </span>
                    </div>
                    <SyncActivityDetails
                      page={activities.data?.sources[source.connectorId]}
                      loading={activities.isPending}
                      failed={activities.isError}
                      onRetry={() => activities.refetch()}
                    />
                  </div>
                {/each}
              </div>
            {/if}
          </div>
        {/if}
      </div>
    {/if}
  </section>
{/if}
