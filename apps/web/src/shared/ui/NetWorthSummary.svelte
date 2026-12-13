<script module lang="ts">
  export type AssetSection =
    "bank" | "investments" | "crypto" | "manual-assets";
</script>

<script lang="ts">
  import { ChevronRight } from "@lucide/svelte";
  import {
    formatCompactTwd,
    formatCurrency,
    formatDateTime,
  } from "@/shared/format/financial";
  import { moneyState } from "@/shared/state/money-visibility.svelte";
  import { shiftMonth } from "@/shared/date-range";
  import type { ScheduledSyncReport } from "@taiwan-fin-hub/shared";
  let {
    summary,
    today,
    latestAssetSync,
    baseline,
    openAsset,
  }: {
    openAsset: (section: AssetSection) => void;
    summary: {
      grossAssets: number;
      securityPositions: { length: number };
      netWorth: number;
      cardDebt: number;
      loanDebt: number;
      hasUnknownCardBalance: boolean;
      hasUnknownLoanBalance: boolean;
      bankTotal: number;
      depositAccountCount: number;
      investmentTotal: number;
      cryptoTotal: number;
      manualTotal: number;
      manualCount: number;
      holdingCount: number;
      cryptoHoldingCount: number | null;
      missingCurrencies: string[];
    };
    today: string;
    latestAssetSync: string | null;
    baseline: ScheduledSyncReport["previousMonthNetWorth"] | undefined;
  } = $props();
  const worthChange = $derived.by(() => {
    if (
      !baseline ||
      !baseline.date.startsWith(shiftMonth(today.slice(0, 7), -1)) ||
      summary.missingCurrencies.length ||
      summary.hasUnknownCardBalance ||
      summary.hasUnknownLoanBalance ||
      moneyState.hidden
    )
      return null;
    const delta = Math.round(summary.netWorth) - baseline.amount;
    const lastDay = new Date(today.slice(0, 7) + "-01T00:00:00Z");
    lastDay.setUTCDate(0);
    return {
      label:
        baseline.date === lastDay.toISOString().slice(0, 10)
          ? "較上月底"
          : "較 " + baseline.date.slice(5).replace("-", "/"),
      delta,
      percent:
        baseline.amount > 0 && delta !== 0
          ? ((Math.abs(delta) * 100) / baseline.amount).toFixed(1)
          : null,
    };
  });
  const allocation = $derived([
    {
      key: "bank" as const,
      label: "銀行與現金",
      color: "var(--color-steel)",
      available: summary.depositAccountCount > 0,
      value: summary.bankTotal,
      detail: `${summary.depositAccountCount} 個帳戶`,
    },
    {
      key: "investments" as const,
      label: "投資",
      color: "var(--chart-stock, #6574cd)",
      available: summary.securityPositions.length > 0,
      value: summary.investmentTotal,
      detail: `${summary.holdingCount} 個持倉`,
    },
    ...(summary.cryptoHoldingCount != null
      ? [
          {
            key: "crypto" as const,
            label: "加密貨幣",
            color: "var(--chart-crypto, #c0703a)",
            available: true,
            value: summary.cryptoTotal,
            detail: `${summary.cryptoHoldingCount} 個持倉`,
          },
        ]
      : []),
    {
      key: "manual-assets" as const,
      label: "其他資產",
      color: "var(--chart-manual, #b5853f)",
      available: summary.manualCount > 0,
      value: summary.manualTotal,
      detail: `${summary.manualCount} 筆`,
    },
  ]);
  const showShares = $derived(
    !moneyState.hidden &&
      summary.grossAssets > 0 &&
      !summary.missingCurrencies.length &&
      allocation.every((item) => item.value >= 0),
  );
</script>

<section class="min-w-0 pt-3 md:pt-2" aria-label="淨資產">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <h2 class="text-base font-semibold">淨資產</h2>
    {#if latestAssetSync}
      <p class="text-caption text-subtle">
        最近同步 <time datetime={latestAssetSync}
          >{formatDateTime(latestAssetSync)}</time
        >
      </p>
    {:else}
      <p class="text-caption text-subtle">{today.replaceAll("-", "/")}</p>
    {/if}
  </div>
  <div class="mt-2 flex flex-wrap items-baseline gap-x-5 gap-y-1">
    <p
      class="max-w-full break-all text-[clamp(2rem,7vw,3.25rem)] leading-tight font-bold tracking-tight tabular-nums"
    >
      {formatCurrency(summary.netWorth)}
    </p>
    {#if worthChange}
      <p class="flex flex-wrap items-baseline gap-x-2 text-sm">
        <span class="text-subtle">{worthChange.label}</span>
        <span
          class="font-semibold tabular-nums {worthChange.delta > 0
            ? 'text-moss'
            : worthChange.delta < 0
              ? 'text-coral'
              : 'text-subtle'}"
        >
          {#if worthChange.delta === 0}持平{:else}
            {worthChange.delta > 0 ? "+" : ""}{formatCurrency(
              worthChange.delta,
            )}{#if worthChange.percent}（{worthChange.percent}%）{/if}
          {/if}
        </span>
      </p>
    {/if}
  </div>
  <div
    class="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-caption text-subtle tabular-nums"
  >
    <p>
      {#if summary.hasUnknownCardBalance}信用卡負債資料不完整{:else}
        {summary.cardDebt < 0 ? "信用卡溢繳餘額" : "信用卡負債"}
        {formatCurrency(Math.abs(summary.cardDebt))}{/if}
    </p>
    <p>
      {#if summary.hasUnknownLoanBalance}貸款負債資料不完整{:else}貸款負債 {formatCurrency(
          summary.loanDebt,
        )}{/if}
    </p>
  </div>
  {#if showShares}
    <div class="mt-5 flex h-2 overflow-hidden rounded-full" aria-hidden="true">
      {#each allocation as item (item.key)}
        <span
          style:background-color={item.color}
          style:width={(100 * item.value) / summary.grossAssets + "%"}
        ></span>
      {/each}
    </div>
  {/if}
  <div
    class={`grid items-start gap-3 md:gap-6 ${showShares ? "mt-3" : "mt-5"} ${allocation.length > 3 ? "grid-cols-2 md:grid-cols-4" : "grid-cols-3"}`}
  >
    {#each allocation as item (item.key)}
      <button
        type="button"
        disabled={!item.available}
        onclick={() => openAsset(item.key)}
        class="@container group -mx-1 min-w-0 rounded-lg px-1 py-1 text-left enabled:cursor-pointer enabled:hover:bg-ink/5 enabled:active:bg-ink/10"
      >
        <span class="flex items-center gap-1 text-caption text-subtle">
          {#if showShares}
            <span
              class="size-2 shrink-0 rounded-full"
              style:background-color={item.color}
            ></span>
          {/if}
          {item.label}
          {#if item.available}
            <ChevronRight
              class="hidden size-3.5 shrink-0 group-hover:text-steel @min-[6.25rem]:block"
              aria-hidden="true"
            />
          {/if}
        </span>
        <span
          class="mt-1 block break-all text-lg font-semibold tracking-tight tabular-nums md:hidden"
        >
          {formatCompactTwd(item.value)}
        </span>
        <span
          class="mt-1 hidden break-all text-xl font-semibold tracking-tight tabular-nums md:block"
        >
          {formatCurrency(item.value)}
        </span>
        <span
          class="mt-1 flex flex-col flex-wrap items-baseline gap-x-2 text-caption @min-[6.25rem]:flex-row text-subtle tabular-nums"
        >
          {#if showShares}
            <span class="font-medium text-ink"
              ><span class="sr-only">占總資產</span>{(
                (100 * item.value) /
                summary.grossAssets
              ).toFixed(1)}%</span
            >
          {/if}
          <span class="whitespace-nowrap">{item.detail}</span>
        </span>
      </button>
    {/each}
  </div>
</section>
