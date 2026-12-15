<script lang="ts">
  import { onMount, type ComponentProps } from "svelte";
  import {
    ChevronLeft,
    ChevronRight,
    ChevronDown,
    Info,
    TrendingUp,
  } from "@lucide/svelte";
  import { Popover } from "bits-ui";
  import { Area, LineChart, Spline } from "layerchart";
  import { taipeiDateKey } from "@taiwan-fin-hub/shared";
  import { moneyState } from "@/shared/state/money-visibility.svelte";
  import TabsList from "@/shared/ui/TabsList.svelte";
  import TabsTrigger from "@/shared/ui/TabsTrigger.svelte";
  import {
    ChartContainer,
    ChartTooltip,
    type ChartConfig,
  } from "@/shared/ui/chart";
  import {
    formatCompactTwd,
    formatCurrency,
    formatDate,
  } from "@/shared/format/financial";
  import {
    buildNetWorthChartData,
    filterNetWorthTimeframe,
    getNetWorthComparison,
    getAvailableNetWorthAssets,
    getStockUnrealizedPnl,
    NET_WORTH_COMPARISON_PERIODS,
    NET_WORTH_ASSET_SERIES,
    NET_WORTH_DEFAULT_ASSETS,
    restoreIncludedNetWorthAssets,
    type NetWorthAssetType,
    type NetWorthChartPoint,
    type NetWorthDisplayMode,
    type NetWorthComparisonPeriod,
    type NetWorthTimeframe,
  } from "../model/net-worth-chart";
  import type { NetWorthHistoryRow } from "@/data/assets/types";

  let {
    data = [],
    loading = false,
  }: { data?: NetWorthHistoryRow[]; loading?: boolean } = $props();

  const uid = $props.id();
  const gradientId = `net-worth-fill-${uid.replace(/:/g, "")}`;
  const storageKey = "taiwan-fin-hub-net-worth-chart-included-assets";
  const knownStorageKey = "taiwan-fin-hub-net-worth-chart-known-assets";
  const timeframes: NetWorthTimeframe[] = ["1M", "3M", "6M", "1Y", "ALL"];

  let includedAssets = $state<NetWorthAssetType[]>([
    ...NET_WORTH_DEFAULT_ASSETS,
  ]);
  let focusedAsset = $state<NetWorthAssetType | null>(null);
  let settingsOpen = $state(false);
  let timeframe = $state<NetWorthTimeframe>("1Y");
  let displayMode = $state<NetWorthDisplayMode>("sum");
  let comparisonPeriod = $state<NetWorthComparisonPeriod>("day");

  const availableAssets = $derived(getAvailableNetWorthAssets(data));
  /** 沒有歷史資料的資產類型無法納入，直接不顯示篩選選項。 */
  const assetOptions = $derived(
    NET_WORTH_ASSET_SERIES.filter(({ key }) => availableAssets.has(key)),
  );
  const comparisonData = $derived(buildNetWorthChartData(data, includedAssets));
  const chartData = $derived(
    filterNetWorthTimeframe(comparisonData, timeframe),
  );
  const firstValue = $derived(chartData[0]?.selectedTotal ?? 0);
  const latestValue = $derived(chartData.at(-1)?.selectedTotal ?? 0);
  const latestDate = $derived(chartData.at(-1)?.date);
  /**
   * 今天寫入的最後一點是同步當下的最新值：券商在開盤前同步時其實是前一交易日的收盤，
   * 不代表今天收盤，因此標成「目前」而不是日期。
   */
  let today = $state(taipeiDateKey(new Date()));
  const latestIsCurrent = $derived(
    latestDate !== undefined && latestDate === today,
  );
  const changeValue = $derived(latestValue - firstValue);
  const changePercent = $derived(
    firstValue > 0 ? (changeValue / firstValue) * 100 : null,
  );
  let chart = $state<ComponentProps<typeof LineChart>["context"]>();
  let pinnedDate = $state<string | null>(null);
  const hoverPoint = $derived(
    chart?.tooltip?.data as NetWorthChartPoint | null | undefined,
  );
  const dateIndices = $derived(
    new Map(chartData.map((point, index) => [point.date, index])),
  );
  const selectedIndex = $derived.by(() => {
    const date = hoverPoint?.date ?? pinnedDate;
    return (date ? dateIndices.get(date) : undefined) ?? chartData.length - 1;
  });
  const selected = $derived(chartData[selectedIndex]);
  function selectDate(date: string) {
    pinnedDate = date === latestDate ? null : date;
  }
  function changeLabel(value: number, percent: number | null) {
    if (moneyState.hidden) return formatCurrency(value);
    if (Math.round(Math.abs(value)) === 0) return "持平";
    const sign = value > 0 ? "+" : "−";
    return (
      sign +
      formatCurrency(Math.abs(value)) +
      (percent === null ? "" : `（${sign}${Math.abs(percent).toFixed(1)}%）`)
    );
  }
  const comparison = $derived(
    getNetWorthComparison(comparisonData, comparisonPeriod, selected),
  );
  const comparisonOption = $derived(
    NET_WORTH_COMPARISON_PERIODS.find(
      (option) => option.key === comparisonPeriod,
    ),
  );
  const selectedSeries = $derived(
    NET_WORTH_ASSET_SERIES.filter(
      ({ key }) => includedAssets.includes(key) && availableAssets.has(key),
    ),
  );
  const activeFocus = $derived(
    displayMode === "breakdown" &&
      selectedSeries.some(({ key }) => key === focusedAsset)
      ? focusedAsset
      : null,
  );
  /** 成本只能與股票市值比較；同時選了存款等其他資產時不顯示。 */
  const showCost = $derived(
    selectedSeries.length === 1 &&
      selectedSeries[0]!.key === "stock" &&
      chartData.some((point) => point.stockCost !== undefined),
  );
  const selectedCost = $derived(showCost ? selected?.stockCost : undefined);
  const selectedPnl = $derived(
    showCost && selected ? getStockUnrealizedPnl(selected) : null,
  );
  /** 成本線含美股買進、但美股市值還沒進入走勢的區間；這段的未實現損益不含美股。 */
  const costIncludesUnvalued = $derived(
    showCost && chartData.some((point) => (point.stockCostUnvalued ?? 0) > 0),
  );
  const chartConfig: ChartConfig = $derived({
    selectedTotal: {
      label: showCost ? "市值" : "淨資產",
      color: "var(--color-steel)",
    },
    ...Object.fromEntries(
      NET_WORTH_ASSET_SERIES.map((series) => [series.key, series]),
    ),
    stockCost: { label: "投入成本", color: "var(--chart-stock-cost, #c9a227)" },
  });
  const chartSeries = $derived([
    ...(displayMode === "sum"
      ? [
          {
            key: "selectedTotal",
            label: showCost ? "市值" : "淨資產",
            value: "selectedTotal",
            color: "var(--color-selectedTotal)",
          },
        ]
      : selectedSeries.map(({ key, label }) => ({
          key,
          label,
          value: key,
          color: `var(--color-${key})`,
        }))),
    ...(showCost
      ? [
          {
            key: "stockCost",
            label: "投入成本",
            value: "stockCost",
            color: "var(--color-stockCost)",
          },
        ]
      : []),
  ]);

  onMount(() => {
    try {
      const restored = restoreIncludedNetWorthAssets(
        JSON.parse(localStorage.getItem(storageKey) ?? "null"),
        JSON.parse(localStorage.getItem(knownStorageKey) ?? "null"),
      );
      if (restored) includedAssets = restored;
    } catch {
      /* keep defaults */
    }
  });

  // 頁面跨過台北午夜仍開著，或隔天從背景恢復時，更新「今天」，讓舊資料改回顯示日期。
  onMount(() => {
    const refreshToday = () => (today = taipeiDateKey(new Date()));
    const timer = setInterval(refreshToday, 60_000);
    document.addEventListener("visibilitychange", refreshToday);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshToday);
    };
  });

  function toggleAsset(asset: NetWorthAssetType) {
    if (!availableAssets.has(asset)) return;
    const next = includedAssets.includes(asset)
      ? includedAssets.filter((item) => item !== asset)
      : [...includedAssets, asset];
    if (next.length === 0) return;
    pinnedDate = null;
    includedAssets = next;
    localStorage.setItem(storageKey, JSON.stringify(next));
    localStorage.setItem(
      knownStorageKey,
      JSON.stringify(NET_WORTH_ASSET_SERIES.map(({ key }) => key)),
    );
  }

  function pointLabel(date: string | undefined) {
    return latestIsCurrent && date === latestDate
      ? "目前"
      : (date?.replaceAll("-", "/") ?? "");
  }

  /** 提示框的未實現損益：該日市值減投入成本；美股市值還沒進入走勢時不含美股。 */
  function pnlFooter(data: unknown) {
    const result = getStockUnrealizedPnl(data as NetWorthChartPoint);
    if (!result) return null;
    const { pnl, percent, excludesUnvalued } = result;
    return {
      label: excludesUnvalued ? "未實現損益（不含美股）" : "未實現損益",
      value: moneyState.hidden
        ? formatCurrency(pnl)
        : `${pnl > 0 ? "+" : ""}${formatCurrency(pnl)}${percent === null ? "" : `（${pnl > 0 ? "+" : pnl < 0 ? "−" : ""}${Math.abs(percent).toFixed(1)}%）`}`,
      class: pnl > 0 ? "text-moss" : pnl < 0 ? "text-coral" : "",
    };
  }

  function xValue(point: NetWorthChartPoint) {
    return new Date(`${point.date}T00:00:00`);
  }

  function formatAxisDate(value: unknown) {
    const date = value instanceof Date ? value : new Date(String(value));
    if (Number.isNaN(date.getTime())) return "";
    if (
      latestIsCurrent &&
      date.getTime() === new Date(`${latestDate}T00:00:00`).getTime()
    )
      return "目前";
    return new Intl.DateTimeFormat("zh-TW", {
      month: "numeric",
      day: "numeric",
    }).format(date);
  }
</script>

{#snippet chartTooltip()}
  <ChartTooltip
    focusedKey={activeFocus}
    indicator={displayMode === "sum" ? "dot" : "line"}
    titleFormatter={(point) => pointLabel((point as NetWorthChartPoint).date)}
    valueFormatter={(value) => formatCurrency(Number(value))}
    footer={showCost ? pnlFooter : undefined}
  />
{/snippet}

<section class="min-w-0 max-w-full" aria-label="資產走勢">
  <div class="grid gap-3 pb-3">
    <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
      <h2 class="flex items-center gap-2 text-base font-semibold">
        <TrendingUp class="size-4 text-steel" />資產走勢
      </h2>
      {#if chartData.length > 1 && !loading}
        <div
          class="flex flex-wrap items-baseline gap-x-2 text-caption text-subtle"
        >
          <span>區間變化</span>
          <span
            class="font-semibold tabular-nums {moneyState.hidden ||
            changeValue === 0
              ? 'text-subtle'
              : changeValue > 0
                ? 'text-moss'
                : 'text-coral'}"
          >
            {changeLabel(changeValue, changePercent)}
          </span>
          <span class="whitespace-nowrap tabular-nums"
            >{pointLabel(chartData[0].date)} – {pointLabel(latestDate)}</span
          >
        </div>
      {/if}
    </div>
    <div class="flex flex-wrap items-start justify-between gap-x-2 gap-y-3">
      <div class="min-w-0">
        <TabsList
          aria-label="資產走勢期間"
          class="grid h-11 grid-cols-5 gap-1 rounded-lg border-0 bg-ink/5 p-0.5 text-caption"
        >
          {#each timeframes as option (option)}
            <TabsTrigger
              class={`h-10 cursor-pointer rounded-md px-2.5 py-1 text-sm font-semibold shadow-none ${timeframe === option ? "bg-steel-solid text-white" : "text-subtle hover:bg-ink/5 hover:text-ink"}`}
              active={timeframe === option}
              onclick={() => {
                timeframe = option;
                pinnedDate = null;
              }}>{option === "ALL" ? "全部" : option}</TabsTrigger
            >
          {/each}
        </TabsList>
      </div>
      <button
        type="button"
        aria-expanded={settingsOpen}
        aria-controls="net-worth-display-settings"
        onclick={() => (settingsOpen = !settingsOpen)}
        class="flex min-h-10 cursor-pointer items-center gap-1.5 text-caption text-subtle"
      >
        顯示設定 <ChevronDown
          class={`size-3.5 transition-transform ${settingsOpen ? "rotate-180" : ""}`}
        />
      </button>
      <div
        id="net-worth-display-settings"
        hidden={!settingsOpen}
        class="flex basis-full flex-wrap [&[hidden]]:hidden items-center justify-between gap-3 border-t border-ink/5 pt-3"
      >
        <div
          class="flex flex-wrap items-center gap-1.5"
          aria-label="資產類型篩選"
        >
          <span class="text-caption font-medium text-subtle">包含</span>
          {#each assetOptions as option (option.key)}
            {@const active = includedAssets.includes(option.key)}
            <button
              class={`flex items-center gap-1.5 rounded-md px-2 py-2 text-caption font-medium transition hover:bg-ink/5 hover:text-steel ${active ? "bg-ink/5 text-ink" : "bg-transparent text-subtle"}`}
              aria-pressed={active}
              onclick={() => toggleAsset(option.key)}
              ><span
                class="size-2 rounded-full"
                style={`background:${option.color}`}
              ></span>{option.label}</button
            >
          {/each}
        </div>
        <TabsList
          class="h-9 gap-1 rounded-lg border-0 bg-ink/5 p-0.5 text-caption"
        >
          {#each [{ key: "sum", label: "總和" }, { key: "breakdown", label: "分類" }] as option (option.key)}
            <TabsTrigger
              class={`h-8 cursor-pointer rounded-md px-2 py-0.5 text-sm font-semibold shadow-none ${displayMode === option.key ? "bg-steel-solid text-white" : "text-subtle hover:bg-ink/5 hover:text-ink"}`}
              active={displayMode === option.key}
              onclick={() => (displayMode = option.key as NetWorthDisplayMode)}
              >{option.label}</TabsTrigger
            >
          {/each}
        </TabsList>
      </div>
    </div>
  </div>
  <div class="min-w-0 overflow-hidden">
    {#if loading}
      <div class="flex h-64 items-center justify-center text-sm text-subtle">
        載入趨勢中…
      </div>
    {:else if chartData.length === 0}
      <div
        class="flex h-64 items-center justify-center rounded-lg bg-ink/2 text-sm text-subtle"
      >
        尚無淨資產歷史資料。
      </div>
    {:else}
      <div class="mb-4">
        <div
          class="flex max-w-md flex-wrap items-center justify-between gap-x-2 gap-y-1"
        >
          <div class="min-w-0">
            <p class="mb-1 flex items-baseline gap-2 text-caption text-subtle">
              已選資產合計
              <time
                datetime={selected.date}
                class="font-semibold tabular-nums text-steel"
                >{pointLabel(selected.date)}</time
              >
            </p>
            <p
              class="text-2xl font-semibold tracking-tight tabular-nums sm:text-3xl"
            >
              {formatCurrency(selected.selectedTotal)}
            </p>
          </div>
          {#if chartData.length > 1}
            <div
              class="flex items-center text-steel max-[360px]:w-full max-[360px]:justify-between"
            >
              <button
                type="button"
                aria-label="上一筆資產紀錄"
                class="grid size-11 place-items-center rounded-full enabled:hover:bg-ink/5 disabled:opacity-30"
                disabled={selectedIndex === 0}
                onclick={() => selectDate(chartData[selectedIndex - 1].date)}
                ><ChevronLeft class="size-5" /></button
              >
              <button
                type="button"
                aria-label="回到最新資產紀錄"
                class="min-h-11 px-1 text-sm font-semibold disabled:text-subtle"
                disabled={selectedIndex === chartData.length - 1}
                onclick={() => (pinnedDate = null)}>最新</button
              >
              <button
                type="button"
                aria-label="下一筆資產紀錄"
                class="grid size-11 place-items-center rounded-full enabled:hover:bg-ink/5 disabled:opacity-30"
                disabled={selectedIndex === chartData.length - 1}
                onclick={() => selectDate(chartData[selectedIndex + 1].date)}
                ><ChevronRight class="size-5" /></button
              >
            </div>
          {/if}
        </div>
        {#if showCost}
          <dl class="mt-3 flex max-w-md flex-wrap gap-x-3 gap-y-2 tabular-nums">
            <div class="flex-1">
              <dt class="flex items-center text-caption text-subtle">
                投入成本
                {#if costIncludesUnvalued}
                  <Popover.Root>
                    <Popover.Trigger
                      aria-label="投入成本計算說明"
                      openOnHover
                      class="-my-1.5 flex size-8 items-center justify-center rounded-full hover:bg-ink/5 hover:text-steel focus-visible:text-steel"
                    >
                      <Info class="size-4" aria-hidden="true" />
                    </Popover.Trigger>
                    <Popover.Portal>
                      <Popover.Content
                        aria-label="投入成本計算說明"
                        side="top"
                        sideOffset={4}
                        collisionPadding={12}
                        class="z-[70] w-64 max-w-[calc(100vw-1.5rem)] rounded-xl border border-border bg-popover p-3 text-sm leading-relaxed text-popover-foreground shadow-lg outline-none"
                      >
                        美股成本自買進日起計入，首次同步前的損益不含美股。
                      </Popover.Content>
                    </Popover.Portal>
                  </Popover.Root>
                {/if}
              </dt>
              <dd
                class="mt-1 whitespace-nowrap text-base font-semibold tracking-tight"
              >
                {selectedCost === undefined
                  ? "尚無紀錄"
                  : formatCurrency(selectedCost)}
              </dd>
            </div>
            <div class="flex-1">
              <dt class="text-caption text-subtle">
                未實現損益{selectedPnl?.excludesUnvalued ? "（不含美股）" : ""}
              </dt>
              {#if selectedPnl}
                {@const { pnl, percent } = selectedPnl}
                <dd
                  class="mt-1 min-h-11 font-semibold {pnl > 0
                    ? 'text-moss'
                    : pnl < 0
                      ? 'text-coral'
                      : ''}"
                >
                  <span class="block whitespace-nowrap text-base tracking-tight"
                    >{!moneyState.hidden && pnl > 0 ? "+" : ""}{formatCurrency(
                      pnl,
                    )}</span
                  >
                  {#if percent !== null && !moneyState.hidden}
                    <span class="block text-sm"
                      >({pnl > 0 ? "+" : pnl < 0 ? "−" : ""}{Math.abs(
                        percent,
                      ).toFixed(1)}%)</span
                    >
                  {/if}
                </dd>
              {:else}
                <dd class="mt-1 min-h-11 text-base font-semibold">尚無紀錄</dd>
              {/if}
            </div>
          </dl>
        {/if}
      </div>
      <ChartContainer
        config={chartConfig}
        onpointerup={() => {
          if (hoverPoint) selectDate(hoverPoint.date);
        }}
        class="h-60 min-h-60 w-full min-w-0 sm:h-80 sm:min-h-80"
      >
        <LineChart
          bind:context={chart}
          data={chartData}
          x={xValue}
          series={chartSeries}
          padding={{ top: 16, right: 18, bottom: 28, left: 48 }}
          yBaseline={null}
          yNice={true}
          axis={true}
          grid={false}
          tooltip={chartTooltip}
          props={{
            xAxis: {
              format: formatAxisDate,
              tickSpacing: 110,
              tickMarks: false,
            },
            yAxis: {
              format: (value: unknown) => formatCompactTwd(Number(value)),
              ticks: 4,
              tickMarks: false,
              grid: { opacity: 0.35 },
            },
            spline: { strokeWidth: 2.5 },
            highlight: { points: true, lines: true },
          }}
        >
          {#snippet marks({ context })}
            {#if !hoverPoint && selected.date !== latestDate}
              {@const x = context.xScale(xValue(selected))}
              <line
                x1={x}
                x2={x}
                y1={0}
                y2={context.height}
                stroke="var(--color-steel)"
                stroke-dasharray="4 3"
                opacity="0.5"
                pointer-events="none"
              />
            {/if}
            {#if displayMode === "sum"}
              <defs>
                <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                  <stop
                    offset="0%"
                    stop-color="var(--color-selectedTotal)"
                    stop-opacity="var(--chart-area-opacity, 0.18)"
                  />
                  <stop
                    offset="100%"
                    stop-color="var(--color-selectedTotal)"
                    stop-opacity="0.01"
                  />
                </linearGradient>
              </defs>
              <Area
                seriesKey="selectedTotal"
                fill={`url(#${gradientId})`}
                line={{
                  strokeWidth: 2.5,
                  "stroke-linecap": "round",
                  "stroke-linejoin": "round",
                }}
              />
              <circle
                cx={context.xScale(xValue(selected))}
                cy={context.yScale(selected.selectedTotal)}
                r="4"
                fill="var(--color-selectedTotal)"
                stroke="var(--color-paper)"
                stroke-width="2"
                pointer-events="none"
              />
            {/if}
            {#if showCost}
              <Spline
                seriesKey="stockCost"
                strokeWidth={2}
                stroke-dasharray="5 4"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            {/if}
            {#if displayMode !== "sum"}
              {#each selectedSeries as series (series.key)}
                {@const value = selected[series.key]}
                <g
                  opacity={activeFocus && activeFocus !== series.key ? 0.2 : 1}
                >
                  <Spline
                    seriesKey={series.key}
                    strokeWidth={activeFocus === series.key ? 3 : 2.5}
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  />
                  {#if value !== undefined}
                    <circle
                      cx={context.xScale(xValue(selected))}
                      cy={context.yScale(value)}
                      r="4"
                      fill={`var(--color-${series.key})`}
                      stroke="var(--color-paper)"
                      stroke-width="2"
                      pointer-events="none"
                    />
                  {/if}
                </g>
              {/each}
            {/if}
          {/snippet}
        </LineChart>
      </ChartContainer>
      <div class="mt-2 flex min-w-0 flex-wrap items-center gap-3 pt-3">
        {#if displayMode === "breakdown"}
          <div
            class="grid w-full grid-cols-2 gap-2 sm:flex sm:flex-wrap"
            aria-label="分類資產圖例"
          >
            {#each selectedSeries as item (item.key)}
              {@const value = selected[item.key]}
              <button
                type="button"
                aria-pressed={activeFocus === item.key}
                onclick={() =>
                  (focusedAsset = activeFocus === item.key ? null : item.key)}
                class={`min-w-0 cursor-pointer rounded-lg border px-3 py-2 text-left transition-colors ${activeFocus === item.key ? "border-steel/30 bg-steel/5" : "border-transparent hover:bg-ink/5"}`}
              >
                <span
                  class="flex items-center gap-1.5 text-caption text-subtle"
                >
                  <span
                    class="size-2 shrink-0 rounded-full"
                    style={`background:${item.color}`}
                  ></span>
                  {item.label}
                </span>
                <span
                  class="mt-1 block whitespace-nowrap text-sm font-semibold tabular-nums text-ink"
                >
                  {value === undefined ? "尚無紀錄" : formatCurrency(value)}
                </span>
              </button>
            {/each}
          </div>
        {:else if chartData.length > 1}
          <span class="text-caption text-subtle"
            >點選或左右滑動圖表，查看各日合計</span
          >
        {/if}
      </div>
      <details class="@container group mt-4 border-t border-ink/8 pt-3">
        <summary
          class="flex min-h-10 cursor-pointer list-none flex-wrap items-center justify-between gap-2 text-caption [&::-webkit-details-marker]:hidden"
        >
          <span class="text-subtle">
            {#if comparison}
              {formatDate(comparison.previousDate)} → {formatDate(
                comparison.currentDate,
              )}
            {:else}
              {formatDate(selected.date)} · {comparisonOption?.label ??
                "較昨日"}
            {/if}
            <span class="ml-2 font-medium text-ink">
              {#if !comparison}尚無有效快照
              {:else}{changeLabel(comparison.changeValue, null)}{/if}
            </span>
          </span>
          <span class="flex items-center gap-1.5 text-subtle"
            >比較明細 <ChevronDown
              class="size-3.5 transition-transform group-open:rotate-180"
            /></span
          >
        </summary>
        <div
          class="mt-3 grid min-w-0 gap-3 @min-[40rem]:grid-cols-[auto_minmax(18rem,24rem)] @min-[40rem]:items-start @min-[40rem]:justify-between"
        >
          <div class="flex min-w-0 flex-wrap items-center gap-2">
            <span class="shrink-0 text-caption font-semibold text-subtle"
              >比較</span
            >
            <TabsList
              class="grid h-9 grid-cols-3 gap-1 rounded-lg border-0 bg-ink/5 p-0.5 text-caption"
            >
              {#each NET_WORTH_COMPARISON_PERIODS as option (option.key)}
                <TabsTrigger
                  class={`h-8 cursor-pointer rounded-md px-2 py-0.5 text-sm font-semibold shadow-none ${comparisonPeriod === option.key ? "bg-steel-solid text-white" : "text-subtle hover:bg-ink/5 hover:text-ink"}`}
                  active={comparisonPeriod === option.key}
                  onclick={() => (comparisonPeriod = option.key)}
                  >{option.label}</TabsTrigger
                >
              {/each}
            </TabsList>
          </div>
          {#if comparison && comparisonOption}
            <div class="grid min-w-0 gap-2 py-2 text-sm">
              <div
                class="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-3"
              >
                <span class="text-subtle"
                  >{formatDate(comparison.currentDate)}</span
                >
                <span
                  class="whitespace-nowrap text-right font-semibold tabular-nums sm:text-base"
                  >{formatCurrency(comparison.currentValue)}</span
                >
              </div>
              <div
                class="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-3"
              >
                <span class="min-w-0">
                  <span class="block font-medium text-subtle"
                    >{comparison.previousDate === comparison.targetDate
                      ? comparisonOption.label
                      : "最近可用紀錄"}</span
                  >
                  <span class="mt-0.5 block text-caption text-subtle">
                    {formatDate(comparison.previousDate)}
                  </span>
                </span>
                <span
                  class="whitespace-nowrap text-right font-semibold tabular-nums sm:text-base"
                  >{formatCurrency(comparison.previousValue)}</span
                >
              </div>
              <div
                class="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-3 border-t border-ink/8 pt-1.5"
              >
                <span class="font-semibold text-subtle">變化</span>
                <span
                  class={`whitespace-nowrap text-right font-semibold tabular-nums sm:text-base ${comparison.changeValue > 0 ? "text-moss" : comparison.changeValue < 0 ? "text-coral" : "text-subtle"}`}
                >
                  {changeLabel(
                    comparison.changeValue,
                    comparison.changePercent,
                  )}
                </span>
              </div>
            </div>
          {:else}
            <p class="text-caption text-subtle">
              所選日期之前沒有符合比較期間的紀錄
            </p>
          {/if}
        </div>
      </details>
    {/if}
  </div>
</section>
