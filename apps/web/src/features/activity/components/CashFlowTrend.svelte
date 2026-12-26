<script lang="ts">
  import { moneyState } from "@/shared/state/money-visibility.svelte";

  type Point = {
    month: string;
    income: number;
    expense: number;
    missingRates: string[];
  };
  let {
    points,
    selectedMonth,
    currentMonth,
    firstYear,
    dataIncomplete,
    onSelect,
  }: {
    points: Point[];
    selectedMonth: string;
    currentMonth: string;
    firstYear: number;
    dataIncomplete: boolean;
    onSelect: (month: string) => void;
  } = $props();

  const series = $derived(
    points.map((point) => ({ ...point, net: point.income - point.expense })),
  );
  const incompleteMonths = $derived(
    points
      .filter((point) => point.missingRates.length)
      .map(
        (point) =>
          `${point.month.replace("-", "/")}（${point.missingRates.join("、")}）`,
      ),
  );
  const compact = new Intl.NumberFormat("zh-TW", {
    notation: "compact",
    maximumFractionDigits: 2,
  });
  const scale = $derived.by(() => {
    const amounts = series.flatMap(({ income, expense, net }) => [
      income,
      expense,
      net,
    ]);
    const min = Math.min(0, ...amounts);
    const max = Math.max(0, ...amounts);
    const rough = Math.max(1, (max - min) / 4);
    const unit = 10 ** Math.floor(Math.log10(rough));
    const step =
      ([1, 2, 2.5, 5, 10].find((n) => n * unit >= rough) ?? 10) * unit;
    const low = Math.floor(min / step);
    const high = min === max ? 1 : Math.ceil(max / step);
    return {
      min: low * step,
      max: high * step,
      ticks: Array.from({ length: high - low + 1 }, (_, i) => (low + i) * step),
    };
  });
  function y(value: number) {
    return (100 * (scale.max - value)) / (scale.max - scale.min);
  }
  function x(index: number) {
    return (100 * (index + 0.5)) / series.length;
  }
</script>

<section aria-label="現金流趨勢" class="min-w-0 border-b border-ink/10 pb-5">
  <div class="flex items-center justify-between gap-2">
    <h2 class="font-semibold">現金流趨勢</h2>
    <div class="flex items-center gap-3">
      {#if selectedMonth !== currentMonth}
        <button
          type="button"
          class="-my-1.5 min-h-9 text-sm font-semibold text-steel"
          onclick={() => onSelect(currentMonth)}>回到本月</button
        >
      {/if}
      <span class="text-caption text-subtle"
        >{points[0].month.replace("-", "/")} – {points[
          points.length - 1
        ].month.replace("-", "/")}</span
      >
    </div>
  </div>
  {#if dataIncomplete}
    <p class="py-8 text-center text-sm text-subtle">
      活動資料尚未完整載入，現金流趨勢暫不計算。
    </p>
  {:else}
    {#if incompleteMonths.length}
      <p class="mt-2 text-caption text-coral" role="status">
        {incompleteMonths.join("、")} 缺少匯率，收支與淨流入僅計入可換算的金額。
      </p>
    {/if}
    <div
      aria-hidden="true"
      class="mt-3 flex items-center gap-4 text-caption text-subtle"
    >
      <span class="flex items-center gap-1.5"
        ><span class="size-2.5 rounded-sm bg-emerald-700 dark:bg-emerald-400"
        ></span>收入</span
      >
      <span class="flex items-center gap-1.5"
        ><span class="size-2.5 rounded-sm bg-coral"></span>支出</span
      >
      <span class="flex items-center gap-1.5"
        ><span class="h-0.5 w-4 rounded-full bg-ink"></span>淨流入</span
      >
    </div>
    <div class="relative mb-12 ml-12 mt-6 h-40 md:h-52">
      {#each scale.ticks as tick}
        <div
          aria-hidden="true"
          class="absolute inset-x-0 border-t {tick === 0
            ? 'border-ink/40'
            : 'border-ink/8'}"
          style:top={y(tick) + "%"}
        >
          <span
            class="absolute right-full -translate-y-1/2 whitespace-nowrap pr-2 text-[11px] tabular-nums text-subtle"
            >{moneyState.hidden && tick !== 0
              ? "•••"
              : compact.format(tick)}</span
          >
        </div>
      {/each}
      <div class="absolute inset-0 grid grid-cols-6">
        {#each series as point (point.month)}
          {@const active = point.month === selectedMonth}
          <button
            type="button"
            class="group relative min-w-0 disabled:opacity-40"
            aria-label={`查看 ${point.month.slice(0, 4)} 年 ${Number(point.month.slice(5))} 月收支${point.missingRates.length ? "（缺少匯率）" : ""}`}
            aria-pressed={active}
            disabled={Number(point.month.slice(0, 4)) < firstYear}
            onclick={() => onSelect(point.month)}
          >
            <span
              class="absolute inset-x-0 -bottom-10 -top-3 mx-0.5 rounded-xl {active
                ? 'bg-steel/10'
                : 'group-hover:bg-ink/4'}"
            ></span>
            {#each [point.income, point.expense] as value, i}
              <span
                class="absolute w-[30%] max-w-5 transition-opacity motion-reduce:transition-none {active
                  ? ''
                  : 'opacity-50 group-hover:opacity-80'} {i === 0
                  ? 'right-[calc(50%+1px)] bg-emerald-700 dark:bg-emerald-400'
                  : 'left-[calc(50%+1px)] bg-coral'} {value < 0
                  ? 'rounded-b'
                  : 'rounded-t'}"
                style:top={Math.min(y(0), y(value)) + "%"}
                style:height={Math.abs(y(0) - y(value)) + "%"}
              ></span>
            {/each}
            <span
              class="absolute inset-x-0 -bottom-8 whitespace-nowrap text-xs md:text-sm {active
                ? 'font-bold text-steel'
                : 'text-subtle'}"
              >{Number(point.month.slice(5))} 月{point.missingRates.length
                ? "*"
                : ""}</span
            >
          </button>
        {/each}
      </div>
      <svg
        aria-hidden="true"
        class="pointer-events-none absolute inset-0 size-full overflow-visible text-ink"
      >
        {#each series as point, i}
          {#if i > 0}
            <line
              x1={x(i - 1) + "%"}
              y1={y(series[i - 1].net) + "%"}
              x2={x(i) + "%"}
              y2={y(point.net) + "%"}
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
            />
          {/if}
        {/each}
        {#each series as point, i}
          <circle
            cx={x(i) + "%"}
            cy={y(point.net) + "%"}
            r={point.month === selectedMonth ? 5.5 : 4}
            class="fill-current stroke-paper"
            stroke-width="2"
          />
        {/each}
      </svg>
    </div>
  {/if}
</section>
