<script lang="ts">
  import type { CashFlowInclusion } from "@taiwan-fin-hub/shared";
  import { ChevronDown, SlidersHorizontal, X } from "@lucide/svelte";
  import Button from "@/shared/ui/Button.svelte";
  import Select from "@/shared/ui/Select.svelte";
  import Input from "@/shared/ui/Input.svelte";
  import type {
    ActivityFlowFilter,
    ActivitySourceFilter,
  } from "../model/filter";
  let {
    time = $bindable("all"),
    from = $bindable(""),
    to = $bindable(""),
    source = $bindable<ActivitySourceFilter>("all"),
    flow = $bindable<ActivityFlowFilter>("all"),
    category = $bindable(""),
    cashFlowInclusion = $bindable("all"),
    amountLabel,
    clearAmount,
    month,
    categories,
  }: {
    time?: string;
    from?: string;
    to?: string;
    source?: ActivitySourceFilter;
    flow?: ActivityFlowFilter;
    category?: string;
    cashFlowInclusion?: CashFlowInclusion;
    amountLabel: string;
    clearAmount: () => void;
    month: string;
    categories: { id: string; label: string }[];
  } = $props();
  let open = $state(false);
  const times = $derived([
    { id: "all", label: "全部時間" },
    {
      id: "month",
      label: `${month.slice(0, 4)} 年 ${Number(month.slice(5))} 月`,
    },
    { id: "year", label: "今年" },
    { id: "12months", label: "最近 12 個月" },
    { id: "custom", label: "自訂日期" },
  ]);
  const sources = [
    { id: "all", label: "所有來源" },
    { id: "bank", label: "銀行" },
    { id: "card", label: "信用卡" },
    { id: "invoice", label: "發票" },
    { id: "manual", label: "手動" },
  ];
  const hasFilters = $derived(
    Boolean(amountLabel || category) ||
      [time, source, flow, cashFlowInclusion].some((value) => value !== "all"),
  );
  // 桌面版為單列膠囊選單，以選項文字代替欄位標題；手機面板為左標題、右選項的列表。
  const labelClass = (compact: boolean) =>
    compact
      ? "relative"
      : "relative flex min-h-12 items-center justify-between gap-4 pl-4 text-base";
  const selectClass = (compact: boolean, active: boolean) =>
    compact
      ? `h-9 w-auto cursor-pointer appearance-none rounded-full py-0 pl-4 pr-9 shadow-none field-sizing-content ${active ? "border-steel/30 bg-steel/10 font-medium text-steel" : "bg-card hover:bg-ink/5"}`
      : `h-12 w-auto min-w-0 cursor-pointer appearance-none border-0 bg-transparent py-0 pl-2 pr-10 text-right shadow-none field-sizing-content ${active ? "font-medium text-steel" : "text-subtle"}`;
  const dateClass = (compact: boolean) =>
    compact
      ? "h-9 w-auto rounded-full bg-card px-4 py-0 shadow-none"
      : "h-12 w-auto min-w-0 border-0 bg-transparent py-0 pl-2 pr-4 text-right shadow-none";
  function focusSheet(node: HTMLDivElement) {
    const previous = document.activeElement as HTMLElement | null;
    const elements = () => [
      ...node.querySelectorAll<HTMLElement>(
        "button:not(:disabled), select, input",
      ),
    ];
    elements()[0]?.focus();
    function trap(event: KeyboardEvent) {
      if (event.key !== "Tab") return;
      const targets = elements();
      const first = targets[0];
      const last = targets.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }
    node.addEventListener("keydown", trap);
    return {
      destroy() {
        node.removeEventListener("keydown", trap);
        previous?.focus();
      },
    };
  }
  function reset() {
    time = "all";
    from = "";
    to = "";
    source = "all";
    flow = "all";
    category = "";
    cashFlowInclusion = "all";
    if (amountLabel) clearAmount();
  }
</script>

{#snippet chevron(active: boolean)}
  <ChevronDown
    aria-hidden="true"
    class={`pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 ${active ? "text-steel" : "text-subtle"}`}
  />
{/snippet}

{#snippet fields(compact: boolean)}
  <label class={labelClass(compact)}
    ><span class={compact ? "sr-only" : "shrink-0"}>時間範圍</span><Select
      aria-label="搜尋時間範圍"
      class={selectClass(compact, time !== "all")}
      bind:value={time}
      >{#each times as option}<option value={option.id}>{option.label}</option
        >{/each}</Select
    >{@render chevron(time !== "all")}</label
  >
  {#if time === "custom"}
    <label class={labelClass(compact)}
      ><span class={compact ? "sr-only" : "shrink-0"}>開始日期</span><Input
        aria-label="搜尋開始日期"
        type="date"
        class={dateClass(compact)}
        bind:value={from}
      /></label
    >
    {#if compact}<span aria-hidden="true" class="text-caption text-subtle"
        >～</span
      >{/if}
    <label class={labelClass(compact)}
      ><span class={compact ? "sr-only" : "shrink-0"}>結束日期</span><Input
        aria-label="搜尋結束日期"
        type="date"
        class={dateClass(compact)}
        bind:value={to}
      /></label
    >
  {/if}
  <label class={labelClass(compact)}
    ><span class={compact ? "sr-only" : "shrink-0"}>來源</span><Select
      aria-label="搜尋來源"
      class={selectClass(compact, source !== "all")}
      bind:value={source}
      >{#each sources as option}<option value={option.id}>{option.label}</option
        >{/each}</Select
    >{@render chevron(source !== "all")}</label
  >
  <label class={labelClass(compact)}
    ><span class={compact ? "sr-only" : "shrink-0"}>收支</span><Select
      aria-label="搜尋收支"
      class={selectClass(compact, flow !== "all")}
      bind:value={flow}
      ><option value="all">全部收支</option><option value="income">收入</option
      ><option value="expense">支出</option></Select
    >{@render chevron(flow !== "all")}</label
  >
  <label class={labelClass(compact)}
    ><span class={compact ? "sr-only" : "shrink-0"}>分類</span><Select
      aria-label="搜尋分類"
      class={selectClass(compact, category !== "")}
      bind:value={category}
      ><option value="">所有分類</option>{#each categories as option}<option
          value={option.id}>{option.label}</option
        >{/each}<option value="invoice">發票</option><option value="investment"
        >投資活動</option
      ></Select
    >{@render chevron(category !== "")}</label
  >
  <label class={labelClass(compact)}
    ><span class={compact ? "sr-only" : "shrink-0"}>收支統計</span><Select
      aria-label="搜尋收支統計"
      class={selectClass(compact, cashFlowInclusion !== "all")}
      bind:value={cashFlowInclusion}
      ><option value="all">{compact ? "收支統計" : "全部"}</option><option
        value="included">計入收支</option
      ><option value="excluded">不計入收支</option></Select
    >{@render chevron(cashFlowInclusion !== "all")}</label
  >
{/snippet}

<div class="hidden flex-wrap items-center gap-2 md:flex">
  {@render fields(true)}
  {#if amountLabel}<button
      class="h-9 rounded-full bg-steel/10 px-3 text-sm font-medium text-steel hover:bg-steel/15"
      onclick={clearAmount}>{amountLabel} ×</button
    >{/if}
  {#if hasFilters}<button
      class="h-9 px-2 text-sm text-steel hover:underline"
      onclick={reset}>清除篩選</button
    >{/if}
</div>
<div class="flex flex-wrap items-center gap-2 md:hidden">
  <Button variant="outline" class="h-11 gap-2" onclick={() => (open = true)}
    ><SlidersHorizontal class="size-4" />篩選</Button
  >
  {#each times.slice(0, 2) as option (option.id)}
    <button
      aria-pressed={time === option.id}
      class={`min-h-11 rounded-full px-3 text-caption font-medium ${time === option.id ? "bg-steel/10 text-steel" : "text-subtle hover:bg-ink/5"}`}
      onclick={() => (time = option.id)}>{option.label}</button
    >
  {/each}
  {#if time !== "all" && time !== "month"}
    <span class="rounded-full bg-steel/10 px-3 py-2 text-caption"
      >{time === "custom"
        ? `${from || "不限起日"} ～ ${to || "不限迄日"}`
        : times.find((t) => t.id === time)?.label}</span
    >
    <button
      class="min-h-11 text-caption text-steel"
      onclick={() => {
        time = "all";
        from = "";
        to = "";
      }}>清除時間 ×</button
    >{/if}
  {#if source !== "all"}<button
      class="min-h-11 rounded-full bg-paper px-3 text-caption"
      onclick={() => (source = "all")}
      >{sources.find((s) => s.id === source)?.label} ×</button
    >{/if}
  {#if flow !== "all"}<button
      class="min-h-11 rounded-full bg-paper px-3 text-caption"
      onclick={() => (flow = "all")}
      >{flow === "income" ? "收入" : "支出"} ×</button
    >{/if}
  {#if category}<button
      class="min-h-11 rounded-full bg-paper px-3 text-caption"
      onclick={() => (category = "")}
      >{categories.find((c) => c.id === category)?.label ??
        (category === "investment" ? "投資活動" : "發票")} ×</button
    >{/if}
  {#if amountLabel}<button
      class="min-h-11 rounded-full bg-paper px-3 text-caption"
      onclick={clearAmount}>{amountLabel} ×</button
    >{/if}
  {#if cashFlowInclusion !== "all"}<button
      class="min-h-11 rounded-full bg-paper px-3 text-caption"
      onclick={() => (cashFlowInclusion = "all")}
      >{cashFlowInclusion === "included" ? "計入收支" : "不計入收支"} ×</button
    >{/if}
  {#if hasFilters}<button
      class="min-h-11 px-2 text-caption text-steel"
      onclick={reset}>清除篩選</button
    >{/if}
</div>
{#if open}
  <div
    class="fixed inset-0 z-[70] flex items-end bg-inverse/40 md:hidden"
    role="presentation"
  >
    <button
      class="absolute inset-0"
      aria-label="關閉搜尋篩選"
      onclick={() => (open = false)}
    ></button>
    <div
      use:focusSheet
      role="dialog"
      aria-modal="true"
      aria-label="搜尋篩選"
      tabindex="-1"
      onkeydown={(e) => {
        if (e.key === "Escape") open = false;
      }}
      class="relative max-h-[85dvh] w-full overflow-y-auto rounded-t-2xl bg-card p-5 pb-8"
    >
      <div class="mb-4 flex items-center justify-between">
        <h2 class="text-lg font-semibold">搜尋篩選</h2>
        <Button
          variant="ghost"
          aria-label="關閉篩選面板"
          onclick={() => (open = false)}><X class="size-5" /></Button
        >
      </div>
      <div class="divide-y divide-border rounded-xl border border-border">
        {@render fields(false)}
      </div>
      <Button class="mt-5 h-11 w-full" onclick={() => (open = false)}
        >查看結果</Button
      >
    </div>
  </div>
{/if}
