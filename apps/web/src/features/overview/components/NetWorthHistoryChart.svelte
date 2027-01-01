<script lang="ts">
  import { onMount, type ComponentProps } from "svelte";
  import {
    CalendarDays,
    Check,
    ChevronLeft,
    ChevronRight,
    ChevronDown,
    Info,
    TrendingUp,
  } from "@lucide/svelte";
  import { DropdownMenu, Popover } from "bits-ui";
  import { Area, LineChart, Spline } from "layerchart";
  import { taipeiDateKey } from "@taiwan-fin-hub/shared";
  import { moneyState } from "@/shared/state/money-visibility.svelte";
  import TabsList from "@/shared/ui/TabsList.svelte";
  import TabsTrigger from "@/shared/ui/TabsTrigger.svelte";
  import { ChartContainer, type ChartConfig } from "@/shared/ui/chart";
  import { formatCompactTwd, formatCurrency } from "@/shared/format/financial";
  import {
    buildNetWorthChartData,
    filterNetWorthTimeframe,
    findNetWorthPointAt,
    getNetWorthComparison,
    getAvailableNetWorthAssets,
    getStockUnrealizedPnl,
    NET_WORTH_ASSET_SERIES,
    NET_WORTH_DEFAULT_ASSETS,
    restoreIncludedNetWorthAssets,
    startsAtTimeframeCutoff,
    type NetWorthAssetType,
    type NetWorthChartPoint,
    type NetWorthDisplayMode,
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
  const assetItemClass =
    "flex min-h-11 cursor-pointer items-center gap-2 rounded-lg px-3 outline-none data-highlighted:bg-ink/5 data-disabled:cursor-default";
  const timeframes: NetWorthTimeframe[] = ["1M", "3M", "6M", "1Y", "ALL"];

  const timeframeLabels: Record<NetWorthTimeframe, string> = {
    "1M": "近一個月",
    "3M": "近三個月",
    "6M": "近半年",
    "1Y": "近一年",
    ALL: "全部期間",
  };

  let includedAssets = $state<NetWorthAssetType[]>([
    ...NET_WORTH_DEFAULT_ASSETS,
  ]);
  let displayMode = $state<NetWorthDisplayMode>("sum");
  let focusedAsset = $state<NetWorthAssetType | null>(null);
  let timeframe = $state<NetWorthTimeframe>("1Y");

  const availableAssets = $derived(getAvailableNetWorthAssets(data));
  /** 沒有歷史資料的資產類型沒有走勢可看，不顯示選項。 */
  const assetOptions = $derived(
    NET_WORTH_ASSET_SERIES.filter(({ key }) => availableAssets.has(key)),
  );
  const selectedSeries = $derived(
    assetOptions.filter(({ key }) => includedAssets.includes(key)),
  );
  const allSelected = $derived(selectedSeries.length === assetOptions.length);
  /** 不必展開選單也能看出圖上納入哪些資產。 */
  const assetLabel = $derived(
    selectedSeries.length === 0
      ? "選擇資產"
      : selectedSeries.length === 1
        ? selectedSeries[0]!.label
        : allSelected
          ? "全部資產"
          : `已選 ${selectedSeries.length} 類`,
  );
  /** 只有一類資產時，分類與總和相同，不提供切換。 */
  const canBreakdown = $derived(selectedSeries.length > 1);
  const breakdown = $derived(canBreakdown && displayMode === "breakdown");
  const allChartData = $derived(buildNetWorthChartData(data, includedAssets));
  const chartData = $derived(filterNetWorthTimeframe(allChartData, timeframe));
  const latest = $derived(chartData.at(-1));
  const latestDate = $derived(latest?.date);
  /**
   * 今天寫入的最後一點是同步當下的最新值：券商在開盤前同步時其實是前一交易日的收盤，
   * 不代表今天收盤，因此標成「目前」而不是日期。
   */
  let today = $state(taipeiDateKey(new Date()));
  const latestIsCurrent = $derived(
    latestDate !== undefined && latestDate === today,
  );
  let chart = $state<ComponentProps<typeof LineChart>["context"]>();
  let pinnedDate = $state<string | null>(null);
  /** 切換資產時沿用的日期；該類資產改用其他紀錄或剛好是末筆時，仍保留原本選的日期。 */
  let requestedDate: string | null = null;
  /** 選擇的日期沒有紀錄或超出目前期間時，說明實際顯示的內容。 */
  let dateNotice = $state("");
  const hoverPoint = $derived(
    chart?.tooltip?.data as NetWorthChartPoint | null | undefined,
  );
  const dateIndices = $derived(
    new Map(chartData.map((point, index) => [point.date, index])),
  );
  /** 已選日期；上下筆按鈕與日期欄位以此為準，不受滑鼠預覽影響。 */
  const pinnedIndex = $derived(
    (pinnedDate ? dateIndices.get(pinnedDate) : undefined) ??
      chartData.length - 1,
  );
  const pinned = $derived(chartData[pinnedIndex]);
  const pinnedLatest = $derived(pinnedIndex === chartData.length - 1);
  const previewIndex = $derived(
    hoverPoint ? dateIndices.get(hoverPoint.date) : undefined,
  );
  /** 上方摘要、圖上標記與分類圖例顯示的日期：預覽中的日期優先，否則為已選日期。 */
  const shown = $derived(chartData[previewIndex ?? pinnedIndex]);
  const showingLatest = $derived(shown?.date === latestDate);
  /** 依最長的金額保留寬度，預覽時位數改變也不會讓版面換行。 */
  const widestTotal = $derived(
    chartData
      .map((point) => formatCurrency(point.selectedTotal))
      .reduce((a, b) => (b.length > a.length ? b : a), ""),
  );
  function selectDate(date: string | null) {
    dateNotice = "";
    pinnedDate = date === latestDate ? null : date;
    requestedDate = pinnedDate;
  }
  function pickDate(date: string) {
    const point = findNetWorthPointAt(allChartData, date);
    if (!point) return;
    const notices: string[] = [];
    if (point.date !== date)
      notices.push(
        `${formatDate(date)} 沒有紀錄，改顯示 ${formatDate(point.date)}`,
      );
    if (!dateIndices.has(point.date)) {
      timeframe = "ALL";
      notices.push("已切換到全部期間");
    }
    selectDate(point.date);
    dateNotice = notices.join("；");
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
  function changeTone(value: number) {
    if (moneyState.hidden || Math.round(Math.abs(value)) === 0)
      return "text-subtle";
    return value > 0 ? "text-moss" : "text-coral";
  }
  const comparison = $derived(getNetWorthComparison(chartData, shown));
  const activeFocus = $derived(
    breakdown && selectedSeries.some(({ key }) => key === focusedAsset)
      ? focusedAsset
      : null,
  );
  const onlyStock = $derived(
    selectedSeries.length === 1 && selectedSeries[0]!.key === "stock",
  );
  /** 差額包含期間投入的金額；只看股票時標明是市值變化，避免被當成報酬。 */
  const changeSuffix = $derived(onlyStock ? "市值變化" : "");
  /** 成本只能與股票市值比較；同時選了存款等其他資產時不顯示。 */
  const showCost = $derived(
    onlyStock && chartData.some((point) => point.stockCost !== undefined),
  );
  const shownCost = $derived(showCost ? shown?.stockCost : undefined);
  const shownPnl = $derived(
    showCost && shown ? getStockUnrealizedPnl(shown) : null,
  );
  /** 成本線含美股買進、但美股市值還沒進入走勢的區間；這段的未實現損益不含美股。 */
  const costIncludesUnvalued = $derived(
    showCost && chartData.some((point) => (point.stockCostUnvalued ?? 0) > 0),
  );
  const chartConfig: ChartConfig = $derived({
    selectedTotal: {
      label: onlyStock ? "市值" : "淨資產",
      color: "var(--color-steel)",
    },
    ...Object.fromEntries(
      NET_WORTH_ASSET_SERIES.map((series) => [series.key, series]),
    ),
    stockCost: { label: "投入成本", color: "var(--chart-stock-cost, #c9a227)" },
  });
  const chartSeries = $derived([
    ...(!breakdown
      ? [
          {
            key: "selectedTotal",
            label: onlyStock ? "市值" : "淨資產",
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

  // 捲動或觸控被中斷時結束預覽；capture 可一併收到內層捲動容器的事件。
  onMount(() => {
    const endPreview = () => chart?.tooltip.hide();
    window.addEventListener("scroll", endPreview, {
      capture: true,
      passive: true,
    });
    window.addEventListener("pointercancel", endPreview, { capture: true });
    return () => {
      window.removeEventListener("scroll", endPreview, true);
      window.removeEventListener("pointercancel", endPreview, true);
    };
  });

  function toggleAsset(asset: NetWorthAssetType) {
    setIncludedAssets(
      includedAssets.includes(asset)
        ? includedAssets.filter((item) => item !== asset)
        : [...includedAssets, asset],
    );
  }

  function setIncludedAssets(next: NetWorthAssetType[]) {
    const date = requestedDate;
    includedAssets = next;
    // 沿用已選日期，方便比較同一天；所選資產當天沒有紀錄時會改用最近一筆並說明。
    if (date) {
      pickDate(date);
      requestedDate = date;
    } else dateNotice = "";
    localStorage.setItem(storageKey, JSON.stringify(next));
    localStorage.setItem(
      knownStorageKey,
      JSON.stringify(NET_WORTH_ASSET_SERIES.map(({ key }) => key)),
    );
  }

  /** 紀錄還沒涵蓋整個期間時，改標示實際起始日，避免把較短的變化寫成「近一年」。 */
  const coversTimeframe = $derived(
    startsAtTimeframeCutoff(chartData, timeframe),
  );

  function formatDate(date: string) {
    return date.replaceAll("-", "/");
  }

  function pointLabel(date: string) {
    return latestIsCurrent && date === latestDate ? "目前" : formatDate(date);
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

<section class="min-w-0 max-w-full" aria-label="資產走勢">
  <div class="grid gap-3 pb-3">
    <div class="flex min-h-11 flex-wrap items-center justify-between gap-2">
      <h2 class="flex items-center gap-2 text-base font-semibold">
        <TrendingUp class="size-4 text-steel" />資產走勢
      </h2>
      {#if assetOptions.length > 1 || (assetOptions.length === 1 && !allSelected)}
        <div class="ml-auto flex items-center gap-2">
          {#if canBreakdown}
            <TabsList
              aria-label="走勢呈現方式"
              class="h-11 gap-1 rounded-lg border-0 bg-ink/5 p-0.5"
            >
              {#each [{ key: "sum", label: "總和" }, { key: "breakdown", label: "分類" }] as const as option (option.key)}
                <TabsTrigger
                  class={`h-10 cursor-pointer rounded-md px-2 py-0.5 text-sm font-semibold shadow-none ${displayMode === option.key ? "bg-steel-solid text-white" : "text-subtle hover:bg-ink/5 hover:text-ink"}`}
                  active={displayMode === option.key}
                  onclick={() => (displayMode = option.key)}
                  >{option.label}</TabsTrigger
                >
              {/each}
            </TabsList>
          {/if}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger
              class="flex h-11 cursor-pointer items-center gap-1.5 rounded-md border border-input px-3 text-sm font-semibold hover:bg-ink/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span class="sr-only">走勢包含的資產：</span>{assetLabel}
              <ChevronDown class="size-4 text-subtle" aria-hidden="true" />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                align="end"
                sideOffset={4}
                collisionPadding={12}
                class="z-[70] min-w-44 rounded-xl border border-border bg-popover p-1 text-sm text-popover-foreground shadow-lg outline-none"
              >
                {#if assetOptions.length > 1}
                  <DropdownMenu.CheckboxItem
                    class={assetItemClass}
                    closeOnSelect={false}
                    disabled={allSelected}
                    bind:checked={
                      () => allSelected,
                      () =>
                        setIncludedAssets(
                          NET_WORTH_ASSET_SERIES.map(({ key }) => key),
                        )
                    }
                  >
                    <span class="flex-1">全部</span>
                    {#if allSelected}<Check
                        class="size-4 text-steel"
                        aria-hidden="true"
                      />{/if}
                  </DropdownMenu.CheckboxItem>
                  <DropdownMenu.Separator class="my-1 h-px bg-border" />
                {/if}
                {#each assetOptions as option (option.key)}
                  {@const active = includedAssets.includes(option.key)}
                  <!-- 至少保留一類，最後一個已選項目不能取消。 -->
                  <DropdownMenu.CheckboxItem
                    class={assetItemClass}
                    closeOnSelect={false}
                    disabled={active && selectedSeries.length === 1}
                    bind:checked={() => active, () => toggleAsset(option.key)}
                  >
                    <span
                      class="size-2 rounded-full"
                      style={`background:${option.color}`}
                    ></span>
                    <span class="flex-1">{option.label}</span>
                    {#if active}<Check
                        class="size-4 text-steel"
                        aria-hidden="true"
                      />{/if}
                  </DropdownMenu.CheckboxItem>
                {/each}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>
      {/if}
    </div>
    <div class="min-w-0">
      <TabsList
        aria-label="資產走勢期間"
        class="grid h-11 grid-cols-5 gap-1 rounded-lg sm:w-fit border-0 bg-ink/5 p-0.5 text-caption"
      >
        {#each timeframes as option (option)}
          <TabsTrigger
            class={`h-10 cursor-pointer rounded-md px-2.5 py-1 text-sm font-semibold shadow-none ${timeframe === option ? "bg-steel-solid text-white" : "text-subtle hover:bg-ink/5 hover:text-ink"}`}
            active={timeframe === option}
            onclick={() => {
              timeframe = option;
              selectDate(null);
            }}>{option === "ALL" ? "全部" : option}</TabsTrigger
          >
        {/each}
      </TabsList>
    </div>
  </div>
  <div class="min-w-0 overflow-hidden">
    {#if loading}
      <div class="flex h-64 items-center justify-center text-sm text-subtle">
        載入趨勢中…
      </div>
    {:else if !latest}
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
          <div class="min-w-36">
            <p
              class="mb-1 flex items-baseline gap-1.5 text-caption text-subtle"
            >
              {#if showingLatest}已選資產合計{/if}
              <time
                datetime={shown.date}
                class="font-semibold tabular-nums text-steel"
                >{pointLabel(shown.date)}</time
              >
              {#if !showingLatest}的資產合計{/if}
            </p>
            <p
              class="text-2xl font-semibold tracking-tight tabular-nums after:invisible after:block after:h-0 after:overflow-hidden after:content-[attr(data-widest)] sm:text-3xl"
              data-widest={widestTotal}
            >
              {formatCurrency(shown.selectedTotal)}
            </p>
          </div>
          {#if allChartData.length > 1}
            <div class="-mx-3 flex items-center text-steel sm:mx-0">
              <button
                type="button"
                aria-label="上一筆資產紀錄"
                class="grid size-11 place-items-center rounded-full enabled:hover:bg-ink/5 disabled:opacity-30"
                disabled={pinnedIndex === 0}
                onclick={() => selectDate(chartData[pinnedIndex - 1].date)}
                ><ChevronLeft class="size-5" /></button
              >
              <!-- 透明的原生日期欄位蓋住整個按鈕，點任何位置都由瀏覽器開啟日期選擇器。 -->
              <div
                class={`relative flex h-10 min-w-34 items-center justify-center gap-1.5 overflow-hidden rounded-lg border px-3 text-sm font-semibold tabular-nums focus-within:ring-2 focus-within:ring-ring ${pinnedLatest ? "border-border hover:bg-ink/5" : "border-steel bg-steel/10"}`}
              >
                <CalendarDays class="size-4" aria-hidden="true" />
                <span aria-hidden="true">{formatDate(shown.date)}</span>
                <input
                  type="date"
                  aria-label="選擇資產日期"
                  class="absolute inset-0 size-full cursor-pointer text-base opacity-0 [&::-webkit-calendar-picker-indicator]:absolute [&::-webkit-calendar-picker-indicator]:inset-0 [&::-webkit-calendar-picker-indicator]:size-full [&::-webkit-calendar-picker-indicator]:cursor-pointer"
                  min={allChartData[0].date}
                  max={latest.date}
                  value={pinned.date}
                  onchange={({ currentTarget: input }) => {
                    // 鍵盤輸入年份途中會先出現超出範圍的日期，離開欄位時才處理。
                    if (!input.value || !input.validity.valid) return;
                    pickDate(input.value);
                    input.value = pinned.date;
                  }}
                  onblur={({ currentTarget: input }) => {
                    if (input.value && !input.validity.valid)
                      pickDate(input.value);
                    input.value = pinned.date;
                  }}
                />
              </div>
              <button
                type="button"
                aria-label="下一筆資產紀錄"
                class="grid size-11 place-items-center rounded-full enabled:hover:bg-ink/5 disabled:opacity-30"
                disabled={pinnedLatest}
                onclick={() => selectDate(chartData[pinnedIndex + 1].date)}
                ><ChevronRight class="size-5" /></button
              >
            </div>
          {/if}
        </div>
        {#if comparison}
          <div
            class="mt-1 flex min-h-14 flex-wrap content-start items-center gap-x-2 text-sm text-subtle sm:min-h-9"
            title={`${pointLabel(comparison.previousDate)} → ${pointLabel(comparison.currentDate)}`}
          >
            <span>
              {#if !showingLatest}
                {pointLabel(latest.date)}{onlyStock ? "市值" : ""}
                <span class="font-semibold tabular-nums text-ink"
                  >{formatCurrency(latest.selectedTotal)}</span
                >
              {:else if latestIsCurrent}
                {coversTimeframe
                  ? timeframeLabels[timeframe]
                  : `${pointLabel(comparison.previousDate)} 起`}{changeSuffix}
              {:else}
                {pointLabel(comparison.previousDate)} → {pointLabel(
                  comparison.currentDate,
                )}
                {changeSuffix}
              {/if}
            </span>
            <span
              class="font-semibold tabular-nums {changeTone(
                comparison.changeValue,
              )}"
            >
              {changeLabel(comparison.changeValue, comparison.changePercent)}
            </span>
            {#if !pinnedLatest}
              <button
                type="button"
                class="min-h-9 cursor-pointer px-1 font-semibold text-steel underline underline-offset-4"
                onclick={() => selectDate(null)}>回到最新</button
              >
            {/if}
          </div>
        {/if}
        <p
          role="status"
          class={`text-caption text-subtle ${previewIndex === undefined ? "" : "opacity-0"}`}
        >
          {dateNotice}
        </p>
        {#if showCost}
          <dl class="mt-3 flex max-w-md flex-wrap gap-x-3 gap-y-2 tabular-nums">
            <div class="flex-1">
              <dt class="flex items-center text-caption text-subtle">
                <span
                  class="mr-1.5 w-4 border-t-2 border-dashed"
                  style={`border-color:${chartConfig.stockCost.color}`}
                  aria-hidden="true"
                ></span>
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
                {shownCost === undefined
                  ? "尚無紀錄"
                  : formatCurrency(shownCost)}
              </dd>
            </div>
            <div class="flex-1">
              <dt class="whitespace-nowrap text-caption text-subtle">
                未實現損益{shownPnl?.excludesUnvalued ? "（不含美股）" : ""}
              </dt>
              {#if shownPnl}
                {@const { pnl, percent } = shownPnl}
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
          padding={{ top: 20, right: 18, bottom: 28, left: 48 }}
          yBaseline={null}
          yNice={true}
          axis={true}
          grid={false}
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
          <!-- 預覽數字直接顯示在上方摘要；空的 snippet 用來取代函式庫預設的提示框。 -->
          {#snippet tooltip()}{/snippet}
          {#snippet marks({ context })}
            {#if previewIndex !== undefined || !pinnedLatest}
              {@const x = context.xScale(xValue(shown))}
              {#if previewIndex === undefined}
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
              <!-- 靠近左右邊緣時往內移，避免日期超出圖表。 -->
              <text
                x={Math.min(Math.max(x, 0), context.width - 18)}
                y={-7}
                text-anchor="middle"
                class="fill-steel text-xs font-semibold tabular-nums"
                aria-hidden="true"
                pointer-events="none">{pointLabel(shown.date)}</text
              >
            {/if}
            {#if !breakdown}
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
                cx={context.xScale(xValue(shown))}
                cy={context.yScale(shown.selectedTotal)}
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
            {#if breakdown}
              {#each selectedSeries as series (series.key)}
                {@const value = shown[series.key]}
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
                      cx={context.xScale(xValue(shown))}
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
      {#if breakdown}
        <div
          class="mt-2 grid w-full min-w-0 grid-cols-2 gap-2 pt-3 sm:flex sm:flex-wrap"
          aria-label="分類資產圖例"
        >
          {#each selectedSeries as item (item.key)}
            {@const value = shown[item.key]}
            <button
              type="button"
              aria-pressed={activeFocus === item.key}
              onclick={() =>
                (focusedAsset = activeFocus === item.key ? null : item.key)}
              class={`min-w-0 cursor-pointer rounded-lg border px-3 py-2 text-left transition-colors ${activeFocus === item.key ? "border-steel/30 bg-steel/5" : "border-transparent hover:bg-ink/5"}`}
            >
              <span class="flex items-center gap-1.5 text-caption text-subtle">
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
      {/if}
    {/if}
  </div>
</section>
