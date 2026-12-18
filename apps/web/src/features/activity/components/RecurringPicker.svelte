<script lang="ts">
  import { untrack } from "svelte";
  import { ChevronRight, Search } from "@lucide/svelte";
  import { createInfiniteQuery } from "@tanstack/svelte-query";
  import {
    activityDateKey,
    includesRecurringTransaction,
    type RecurringExpensesResponse,
  } from "@taiwan-fin-hub/shared";
  import { activitySearchQuery } from "@/data/activity/queries";
  import type { ApiClient } from "@/shared/api/client";
  import Input from "@/shared/ui/Input.svelte";
  import { formatCurrency } from "@/shared/format/financial";
  import type { RecurringSource } from "../model/types";

  let {
    api,
    summary,
    searchText = $bindable(),
    onChoose,
    matchCurrency,
  }: {
    api: ApiClient;
    summary: RecurringExpensesResponse;
    searchText: string;
    matchCurrency?: string;
    onChoose: (value?: RecurringSource) => void;
  } = $props();

  let query = $state(untrack(() => searchText.trim()));
  $effect(() => {
    const value = searchText.trim();
    if (value === query) return;
    const timer = setTimeout(() => (query = value), value ? 250 : 0);
    return () => clearTimeout(timer);
  });
  const results = createInfiniteQuery(() => {
    const amount = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(query)
      ? Number(query.replaceAll(",", ""))
      : undefined;
    return activitySearchQuery(() => api, amount == null ? query : "", {
      flow: "expense",
      minAmount: amount,
      maxAmount: amount,
      recurringOnly: true,
    });
  });
  const plans = $derived([
    ...summary.active,
    ...summary.paused,
    ...summary.excluded,
  ]);
  const rows = $derived(
    results.data?.pages.flatMap((page) => {
      const transactions = new Map(
        page.bank.transactions.map((t) => [t.id, t]),
      );
      return page.items.flatMap((item) => {
        const transaction =
          item.transactionId && transactions.get(item.transactionId);
        if (
          !transaction ||
          (matchCurrency && transaction.currency !== matchCurrency)
        )
          return [];
        const linked = plans.some((plan) =>
          includesRecurringTransaction(plan, transaction.id),
        );
        return [
          {
            source: {
              transaction,
              date: activityDateKey(item),
              name: item.title,
            },
            linked,
            account:
              [item.institutionName, item.accountName]
                .filter(Boolean)
                .join(" · ") ||
              (item.manual
                ? "手動"
                : item.source === "card"
                  ? "信用卡"
                  : "銀行"),
          },
        ];
      });
    }) ?? [],
  );
  let list = $state<HTMLDivElement>();
  let more = $state<HTMLButtonElement>();
  $effect(() => {
    if (
      !list ||
      !more ||
      !results.hasNextPage ||
      results.isFetching ||
      results.isError
    )
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        void results.fetchNextPage();
      },
      { root: list, rootMargin: "0px 0px 160px" },
    );
    observer.observe(more);
    return () => observer.disconnect();
  });
</script>

<div class="shrink-0 px-5 pt-4">
  <div class="relative">
    <Search
      class="pointer-events-none absolute left-3 top-3 size-4 text-subtle"
    />
    <Input
      type="search"
      aria-label="搜尋交易名稱或台幣金額"
      placeholder="搜尋交易名稱或台幣金額"
      maxlength="200"
      class="pl-9 text-base"
      bind:value={searchText}
    />
  </div>
  <p class="mt-4 mb-1 text-caption font-medium text-subtle">
    {searchText.trim() ? "搜尋結果" : "最近支出"}
  </p>
</div>
{#key query}
  <div
    bind:this={list}
    class="h-[55dvh] min-h-0 overflow-y-auto overscroll-contain px-5 md:max-h-96"
  >
    {#if query !== searchText.trim() || results.isPending}
      <p role="status" class="py-8 text-center text-subtle">讀取支出中…</p>
    {:else}
      {#each rows as { source, linked, account } (source.transaction.id)}
        <button
          class="flex w-full items-center gap-3 border-b border-ink/10 py-3 text-left enabled:hover:bg-ink/5 disabled:text-subtle"
          disabled={linked}
          onclick={() => onChoose(source)}
        >
          <span class="min-w-0 flex-1">
            <span class="block truncate font-semibold">{source.name}</span>
            <span class="mt-0.5 block truncate text-caption text-subtle"
              >{source.date.replaceAll("-", "/")} · {account}</span
            >
            {#if linked}<span class="block text-caption text-steel"
                >已設為定期支出</span
              >{/if}
          </span>
          <span
            class="max-w-[42%] break-words text-right font-semibold tabular-nums"
            >{formatCurrency(
              -source.transaction.amount,
              source.transaction.currency,
            ).replace("NT$", "$")}</span
          >
          <ChevronRight
            class={linked ? "invisible size-4" : "size-4 shrink-0 text-subtle"}
          />
        </button>
      {:else}
        {#if !results.isError}<p
            role="status"
            class="py-8 text-center text-subtle"
          >
            {query ? "找不到符合的支出" : "尚無可選擇的支出"}
          </p>{/if}
      {/each}
      {#if results.isError}
        <button
          class="min-h-11 w-full text-steel"
          onclick={() =>
            results.isFetchNextPageError
              ? results.fetchNextPage()
              : results.refetch()}>載入失敗，重試</button
        >
      {:else if results.hasNextPage}
        <button
          bind:this={more}
          disabled={results.isFetching}
          class="min-h-11 w-full text-steel"
          onclick={() => results.fetchNextPage()}
          >{results.isFetchingNextPage ? "載入中…" : "載入更多"}</button
        >
      {/if}
    {/if}
  </div>
{/key}
{#if !matchCurrency}
  <div
    class="shrink-0 border-t border-ink/10 px-5 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] text-center text-subtle"
  >
    找不到交易？<button
      class="min-h-11 px-2 font-semibold text-steel"
      onclick={() => onChoose()}>自行輸入</button
    >
  </div>
{/if}
