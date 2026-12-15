<script lang="ts">
  import { onMount } from "svelte";
  import {
    createQuery,
    createMutation,
    useQueryClient,
  } from "@tanstack/svelte-query";
  import {
    CalendarDays,
    Clock3,
    RefreshCw,
    Plus,
    ArrowRightLeft,
    ChevronRight,
    ReceiptText,
    Repeat2,
  } from "@lucide/svelte";
  import {
    analyzeRecurringExpenses,
    writeManualRecurring,
    recurringExpensesQuery,
    updateRecurringPreference,
  } from "@/data/activity/queries";
  import {
    type RecurringExpense,
    type RecurringPreferences,
    type RecurringPreferenceUpdate,
    type RecurringPreference,
  } from "@taiwan-fin-hub/shared";
  import type { ApiClient } from "@/shared/api/client";
  import { formatCurrency, formatDateTime } from "@/shared/format/financial";
  import { moneyState } from "@/shared/state/money-visibility.svelte";
  import { bankAccountsQuery } from "@/data/bank/queries";
  import RecurringEditor from "./RecurringEditor.svelte";
  import EmptyState from "@/shared/ui/EmptyState.svelte";
  let { api }: { api: ApiClient } = $props();
  const client = useQueryClient();
  const query = recurringExpensesQuery(() => api);
  let importing = $state(true);
  let importFailed = $state(false);
  const expenses = createQuery(() => ({ ...query, enabled: !importing }));
  const summary = $derived(expenses.data);
  const prefs = $derived(summary?.preferences ?? {});
  onMount(() => {
    void importLegacy();
  });
  async function importLegacy() {
    importing = true;
    importFailed = false;
    const storageKey = "activity.recurring.v1";
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return;
      const legacy: RecurringPreferences = JSON.parse(raw);
      for (const [key, { name, excluded, cancelledAt }] of Object.entries(
        legacy,
      )) {
        if (
          name !== undefined ||
          excluded !== undefined ||
          cancelledAt !== undefined
        )
          await updateRecurringPreference(api, {
            key,
            changes: { name, excluded, cancelledAt },
            onlyIfMissing: true,
          });
      }
      localStorage.removeItem(storageKey);
    } catch {
      importFailed = true;
    } finally {
      importing = false;
    }
  }
  let opened = $state("");
  let review = $state("");
  const selected = $derived(summary?.active.find((i) => i.key === opened));
  let creating = $state(false);
  const accounts = createQuery(() => ({
    ...bankAccountsQuery(() => api),
    enabled: creating || !!selected?.manual,
  }));
  let deleting = $state(false);
  let list = $state<HTMLElement>();
  const kinds = [
    { label: "固定轉帳", color: "var(--transfer)", icon: ArrowRightLeft },
    { label: "生活帳單", color: "var(--bill)", icon: ReceiptText },
    { label: "訂閱服務", color: "var(--subscription)", icon: Repeat2 },
  ] as const;
  const groups = $derived(
    summary
      ? [
          {
            label: "即將扣款",
            icon: CalendarDays,
            past: false,
            items: summary.active.filter((i) => i.next >= summary.today),
          },
          {
            label: "已過預計扣款日",
            icon: Clock3,
            past: true,
            items: summary.active
              .filter((i) => i.next < summary.today)
              .reverse(),
          },
        ]
      : [],
  );
  const shortTime = new Intl.DateTimeFormat("zh-TW", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  function dateLabel(date: string, today: string) {
    if (date === today) return "今天";
    if (date.slice(0, 4) !== today.slice(0, 4))
      return date.replaceAll("-", "/");
    return date.slice(5).replace("-", "/");
  }
  const ring = $derived.by(() => {
    if (moneyState.hidden || !summary?.monthly) return "var(--color-muted)";
    let end = 0;
    const stops = kinds.map(({ label, color }) => {
      const start = end;
      end += (summary.totals[label] / summary.monthly) * 100;
      return color + " " + start + "% " + end + "%";
    });
    return "conic-gradient(" + stops.join(",") + ")";
  });
  let undoDistinct = $state<{
    key: string;
    manualId: string;
    previous: string | null;
  }>();
  $effect(() => {
    if (!undoDistinct) return;
    const timer = window.setTimeout(() => {
      undoDistinct = undefined;
    }, 5000);
    return () => window.clearTimeout(timer);
  });
  const mutation = createMutation(() => ({
    mutationFn: (update: RecurringPreferenceUpdate) =>
      updateRecurringPreference(api, update),
    onSuccess: async (_, update) => {
      await client.invalidateQueries({ queryKey: query.queryKey });
      if (
        update.changes.distinctId !== undefined &&
        update.changes.manualId === undefined
      )
        return;
      if (
        update.changes.manualId === undefined &&
        (update.changes.name !== undefined || update.changes.kind !== undefined)
      )
        return;
      if (review === update.key) review = "";
      if (opened === update.key) opened = "";
    },
  }));
  const analysis = createMutation(() => ({
    mutationFn: () => analyzeRecurringExpenses(api),
    onSuccess: async (data) => {
      await client.cancelQueries({ queryKey: query.queryKey });
      client.setQueryData(query.queryKey, data);
      opened = "";
      review = "";
    },
  }));
  const manualMutation = createMutation(() => ({
    mutationFn: async (change: Parameters<typeof writeManualRecurring>[1]) => {
      await writeManualRecurring(api, change);
    },
    onSuccess: async (_, change) => {
      await client.invalidateQueries({ queryKey: query.queryKey });
      creating = false;
      if (!change.input || !change.id) opened = "";
      deleting = false;
    },
  }));
  const busy = $derived(
    mutation.isPending || analysis.isPending || manualMutation.isPending,
  );
  const locked = $derived(busy || creating);
  function setCreating(value: boolean) {
    deleting = false;
    manualMutation.reset();
    mutation.reset();
    creating = value;
  }
  function closeDetail() {
    opened = "";
    deleting = false;
  }
  export function backAction() {
    if (creating)
      return { label: "返回定期支出", run: () => setCreating(false) };
    if (selected) return { label: "返回定期支出", run: closeDetail };
  }
  function save(item: RecurringExpense, changes: RecurringPreference) {
    if (!mutation.isPending && !analysis.isPending)
      mutation.mutate({ key: item.key, changes });
  }
  function markDistinct(key: string, manualId: string) {
    const previous = prefs[key]?.distinctId ?? null;
    mutation.mutate(
      { key, changes: { distinctId: manualId } },
      {
        onSuccess: () => {
          undoDistinct = { key, manualId, previous };
        },
      },
    );
  }
  function restoreMatch() {
    if (!undoDistinct || busy) return;
    const { key, previous } = undoDistinct;
    mutation.mutate(
      { key, changes: { distinctId: previous } },
      {
        onSuccess: () => {
          undoDistinct = undefined;
        },
      },
    );
  }
  function name(item: RecurringExpense) {
    return prefs[item.key]?.name || item.name;
  }
  function open(item: RecurringExpense) {
    opened = item.key;
    deleting = false;
    list?.scrollIntoView({ block: "start" });
  }
  function cycle(item: RecurringExpense) {
    return item.interval === 12
      ? "每年"
      : item.interval === 6
        ? "每半年"
        : ["", "每月", "每兩個月", "每季"][item.interval];
  }
  function amount(item: RecurringExpense) {
    return (
      (item.variable ? "約 " : "") + formatCurrency(item.amount, item.currency)
    );
  }
</script>

{#snippet expenseForm(today: string, item?: RecurringExpense)}
  {@const initial = item ? { ...item, name: name(item) } : undefined}
  {#key JSON.stringify( [initial?.key, initial?.name, initial?.kind, initial?.amount, initial?.interval, initial?.next, initial?.anchor, initial?.accountId] )}
    <div class="mt-3 text-ink">
      <RecurringEditor
        item={initial}
        accounts={accounts.data ?? []}
        {today}
        busy={busy || (!!item?.manual && deleting)}
        cancel={() => setCreating(false)}
        submitPreference={save}
        submitManual={(input) =>
          manualMutation.mutate({ input, id: item?.key })}
      />
    </div>
  {/key}
{/snippet}

{#snippet unlink(key: string)}
  <button
    class="min-h-11 shrink-0 font-medium text-steel"
    disabled={locked}
    onclick={() =>
      mutation.mutate({
        key,
        changes: { manualId: null },
      })}>解除合併</button
  >
{/snippet}

{#if importFailed}
  <p role="alert" class="text-coral">
    舊版設定尚未匯入，以下使用伺服器設定。<button
      class="underline"
      onclick={importLegacy}>重試匯入</button
    >
  </p>
{/if}
{#if summary && !importing}
  <div class="flex flex-wrap items-center justify-between gap-2 text-caption">
    <span class="text-subtle"
      >最後分析 <time
        class="block sm:inline"
        datetime={summary.analyzedAt}
        title={formatDateTime(summary.analyzedAt)}
        ><span class="sm:hidden"
          >{shortTime.format(new Date(summary.analyzedAt))}</span
        ><span class="hidden sm:inline"
          >{formatDateTime(summary.analyzedAt)}</span
        ></time
      ></span
    >
    <div class="flex shrink-0 gap-2">
      <button
        class="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-border px-2 sm:px-3 font-medium hover:bg-ink/5 disabled:opacity-60"
        disabled={locked}
        onclick={() => analysis.mutate()}
        ><RefreshCw
          class={analysis.isPending ? "size-3.5 animate-spin" : "size-3.5"}
        />{analysis.isPaused
          ? "等待連線…"
          : analysis.isPending
            ? "分析中…"
            : "重新分析"}</button
      >
      <button
        aria-label="＋ 新增"
        class="inline-flex min-h-10 items-center gap-1 rounded-lg bg-steel-solid px-2.5 sm:px-3 font-semibold text-white hover:brightness-110 disabled:opacity-50"
        disabled={locked}
        onclick={() => setCreating(true)}><Plus class="size-4" />新增</button
      >
    </div>
  </div>
  {#if analysis.isError}<p role="alert" class="text-caption">
      重新分析失敗，仍顯示上次的結果。請稍後再試。
    </p>{/if}
{/if}
{#if manualMutation.isError || mutation.isError}<p
    role="alert"
    class="text-coral"
  >
    定期支出未儲存，請確認資料後重試。
  </p>{/if}
{#if importing || expenses.isPending}
  <EmptyState title="整理定期支出中" body="正在讀取定期支出與扣款紀錄。" />
{:else if !summary}
  <p role="alert">
    無法取得定期支出。<button
      class="text-steel underline"
      onclick={() => expenses.refetch()}>重試</button
    >
  </p>
{:else if creating}
  <div class="mx-auto w-full max-w-2xl">
    {@render expenseForm(summary.today)}
  </div>
{:else if !summary.active.length && !summary.paused.length && !summary.excluded.length}
  <EmptyState
    title="尚未找到定期支出"
    body="近 12 個月內，同一帳戶至少有三期規律扣款後，會在這裡顯示。"
  />
{:else}
  <section
    aria-label="定期支出"
    class="recurring grid min-w-0 items-start gap-6 text-sm tabular-nums lg:grid-cols-[minmax(0,1fr)_minmax(18rem,30%)] lg:gap-8"
  >
    <aside
      class="rounded-2xl border border-border bg-card p-4 sm:p-5 lg:sticky lg:top-44 lg:col-start-2 lg:row-start-1 lg:p-6 xl:top-20"
    >
      <div
        class="grid grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] items-start gap-2 lg:grid-cols-1 lg:gap-5"
      >
        <div>
          <p class="text-caption text-subtle">每月平均支出</p>
          <p
            class="mt-1 break-words text-xl font-semibold tracking-tight sm:text-2xl lg:text-3xl"
          >
            {formatCurrency(summary.monthly)}
          </p>
          <p class="mt-1 text-xs text-subtle sm:text-caption">
            全年預估 {formatCurrency(summary.monthly * 12)}
          </p>
        </div>
        <div
          class="border-l border-border pl-4 lg:flex lg:items-center lg:justify-between lg:gap-2 lg:border-t lg:border-l-0 lg:pt-4 lg:pl-0"
        >
          <p class="text-caption text-subtle">
            本月待扣<span class="hidden lg:inline"> · {summary.count} 筆</span>
          </p>
          <p
            class="mt-1 break-words text-xl font-semibold tracking-tight text-steel sm:text-2xl lg:mt-0 lg:text-lg"
          >
            {formatCurrency(summary.remaining)}
          </p>
          <p class="mt-1 text-xs text-subtle sm:text-caption lg:hidden">
            {summary.count} 筆待扣
          </p>
        </div>
      </div>
      <div
        class="mx-auto my-6 hidden size-40 place-items-center rounded-full lg:grid"
        style:background={ring}
      >
        <div
          class="grid size-[76%] place-content-center rounded-full bg-card text-center"
        >
          <strong class="text-2xl font-semibold">{summary.active.length}</strong
          >
          <span class="text-caption text-subtle">追蹤中</span>
        </div>
      </div>
      <div
        class="mt-4 flex h-2 gap-0.5 overflow-hidden rounded-full bg-muted lg:hidden"
        aria-hidden="true"
      >
        {#if !moneyState.hidden && summary.monthly}
          {#each kinds as kind}
            {#if summary.totals[kind.label]}<span
                style:flex-grow={(summary.totals[kind.label] /
                  summary.monthly) *
                  100}
                style:background={kind.color}
              ></span>{/if}
          {/each}
        {/if}
      </div>
      <div
        class="mt-3 grid grid-cols-3 gap-2 text-caption lg:grid-cols-1 lg:gap-3 lg:text-sm"
      >
        {#each kinds as kind}
          <div
            class="min-w-0 lg:flex lg:items-center lg:justify-between lg:gap-1"
          >
            <span class="flex items-center gap-1.5 text-subtle"
              ><span class="size-2 rounded-full" style:background={kind.color}
              ></span>{kind.label}</span
            >
            <span class="break-words font-semibold"
              >{formatCurrency(summary.totals[kind.label])}</span
            >
          </div>
        {/each}
      </div>
    </aside>
    <div class="min-w-0 space-y-4 lg:col-start-1 lg:row-start-1">
      {#if summary.missing.length}
        <p class="text-coral">
          缺少 {summary.missing.join("、")} 匯率，台幣合計與本月剩餘筆數未包含這些項目。<button
            class="underline"
            onclick={() => expenses.refetch()}>重試匯率</button
          >
        </p>
      {/if}
      {#if expenses.isError}
        <p role="alert" class="text-coral">
          目前顯示快取資料。<button
            class="underline"
            onclick={() => {
              void expenses.refetch();
            }}>重新同步</button
          >
        </p>
      {/if}
      {#if mutation.isPending}
        <p role="status" class="text-subtle">
          {mutation.isPaused ? "等待連線後儲存設定…" : "正在儲存設定…"}
        </p>
      {/if}
      {#each summary.suggestions ?? [] as pair}
        {@const plan = summary.active.find((i) => i.key === pair.manualKey)}
        {@const auto = summary.active.find((i) => i.key === pair.autoKey)}
        {#if plan && auto}
          <div class="rounded-xl bg-amber-50 px-4 py-3 text-amber-900">
            <strong>可能重複的定期支出</strong>
            <p>手動 · {name(plan)} · {cycle(plan)} {amount(plan)}</p>
            <p>自動 · {name(auto)} · {cycle(auto)} {amount(auto)}</p>
            <p class="text-caption">
              目前兩筆都計入。合併後保留手動名稱與類型，金額、週期和扣款日依實際交易自動更新，只計一筆。
            </p>
            <div class="flex gap-5">
              <button
                disabled={locked}
                class="min-h-11 font-semibold"
                onclick={() =>
                  save(auto, {
                    manualId: plan.key,
                    distinctId: null,
                    name: null,
                    kind: null,
                  })}>合併為一筆</button
              >
              <button
                disabled={locked}
                onclick={() => markDistinct(auto.key, plan.key)}
                >是不同支出</button
              >
            </div>
          </div>
        {/if}
      {/each}
      {#each summary.paused as item (item.key)}
        <div class="rounded-xl bg-amber-50 px-4 py-2 text-amber-900">
          <div class="flex items-center justify-between gap-3">
            <div class="min-w-0 break-words">
              <strong>扣款待確認 · {name(item)}</strong>
              <p class="text-caption">連續兩期未見扣款，暫不計入預估。</p>
            </div>
            <button
              class="min-h-11 shrink-0 font-semibold"
              disabled={locked}
              aria-expanded={review === item.key}
              onclick={() => (review = review === item.key ? "" : item.key)}
              >{review === item.key ? "收合" : "查看 ›"}</button
            >
          </div>
          {#if review === item.key}
            <p class="mt-2">
              最後扣款 {item.history[0].date} · {formatCurrency(
                item.history[0].amount,
                item.currency,
              )}
            </p>
            {@render expenseForm(summary.today, item)}
            <button
              disabled={locked}
              class="min-h-11 font-semibold"
              onclick={() => save(item, { cancelledAt: item.history[0].date })}
              >確認已取消</button
            >
            {#if item.mergedKey}{@render unlink(item.key)}{/if}
          {/if}
        </div>
      {/each}
      <div bind:this={list} class="scroll-mt-48 xl:scroll-mt-20">
        {#if selected}
          <div class="mb-1 flex flex-wrap items-center gap-2">
            <h3 class="min-w-0 break-words text-lg font-semibold">
              {name(selected)}
            </h3>
            <span
              class="rounded-md px-2 py-0.5 text-xs font-medium {selected.manual
                ? 'bg-ink/5 text-subtle'
                : 'bg-steel/10 text-steel'}"
              >{selected.manual
                ? "手動新增"
                : selected.mergedKey
                  ? "自動偵測 · 已合併"
                  : "自動偵測"}</span
            >
          </div>
          <p class="text-subtle">
            {cycle(selected)} · {amount(selected)} · 預計 {selected.next}
          </p>
          {#if selected.priceChanged}
            <p class="mt-2 text-amber-700">
              本期扣款金額變動，上期為 {formatCurrency(
                selected.history[1].amount,
                selected.currency,
              )}。
            </p>
          {/if}
          {#if selected.duplicate}<p class="mt-2 text-amber-700">
              部分期別有多筆相近扣款，預估僅採用其中一筆。請至明細核對。
            </p>{/if}
          {@render expenseForm(summary.today, selected)}
          <div class="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
            {#if selected.manual}
              {#if deleting}
                <p class="w-full">確定刪除這項手動支出？</p>
                <button disabled={locked} onclick={() => (deleting = false)}
                  >取消</button
                >
                <button
                  class="min-h-11 text-coral"
                  disabled={locked}
                  onclick={() =>
                    manualMutation.mutate({ id: selected.key, input: null })}
                  >確認刪除</button
                >
              {:else}<button
                  class="min-h-11 text-coral"
                  disabled={locked}
                  onclick={() => (deleting = true)}>刪除支出</button
                >{/if}
            {:else}
              {@const pref = prefs[selected.key]}
              {#if selected.mergedKey}{@render unlink(selected.key)}{/if}
              {#if pref?.name || pref?.kind}
                <button
                  class="min-h-11 text-steel"
                  disabled={locked}
                  onclick={() =>
                    save(selected, {
                      name: null,
                      kind: null,
                    })}
                  >{selected.mergedKey
                    ? "恢復手動名稱與類型"
                    : "恢復自動辨識"}</button
                >
              {/if}
              <button
                disabled={locked}
                class="min-h-11 text-coral"
                onclick={() => save(selected, { excluded: true })}
                >排除這項支出</button
              >
            {/if}
          </div>
          {#if selected.history.length}
            <h4 class="mt-5 font-semibold">
              扣款紀錄 · {selected.history.length} 期
            </h4>
            {#each selected.history as charge}
              <div class="flex justify-between border-b border-ink/10 py-3">
                <span>{charge.date} {charge.pending ? "· 待入帳" : ""}</span
                ><strong
                  >{formatCurrency(charge.amount, selected.currency)}</strong
                >
              </div>
            {/each}
            {#if !selected.manual}
              <p class="mt-3 break-words text-caption text-subtle">
                {selected.variable
                  ? "依最近最多四期平均金額估算。"
                  : "依最近一期金額估算。"}原始摘要 · {selected.originalName ??
                  selected.name}
              </p>
            {/if}
          {/if}
        {:else}
          {#each groups as group}
            {@const GroupIcon = group.icon}
            {#if group.items.length}
              <div class="mb-6 last:mb-0">
                <h3
                  class="mb-2 flex items-center gap-2 text-base font-semibold"
                >
                  <GroupIcon
                    class={group.past
                      ? "size-[18px] text-amber-700"
                      : "size-[18px] text-steel"}
                  />
                  {group.label}
                  <span
                    class="rounded-full bg-ink/5 px-2 text-caption font-medium text-subtle"
                    >{group.items.length}</span
                  >
                </h3>
                {#each group.items as item (item.key)}
                  {@const kind =
                    kinds.find((k) => k.label === item.kind) ?? kinds[2]}
                  {@const Icon = kind.icon}
                  <button
                    class="flex w-full min-w-0 items-center gap-2.5 border-b border-ink/10 py-3 text-left hover:bg-ink/5 md:gap-4 md:px-2"
                    disabled={locked}
                    onclick={() => open(item)}
                  >
                    <span
                      class="grid size-9 shrink-0 place-items-center rounded-xl md:size-10"
                      style:color={kind.color}
                      style:background={"color-mix(in srgb," +
                        kind.color +
                        " 13%,transparent)"}><Icon class="size-[19px]" /></span
                    >
                    <span class="min-w-0 flex-1">
                      <span
                        class="line-clamp-2 break-words font-semibold [overflow-wrap:anywhere]"
                        >{name(item)}</span
                      >
                      <span class="mt-0.5 block text-caption text-subtle">
                        <time class="md:hidden" datetime={item.next}
                          >{dateLabel(item.next, summary.today)} ·
                        </time>{item.kind}<span class="md:hidden">
                          · {cycle(item)}</span
                        >{item.mergedKey
                          ? " · 已合併"
                          : item.manual
                            ? " · 手動"
                            : ""}
                      </span>
                      {#if item.duplicate || item.priceChanged}
                        <span class="text-caption text-amber-700"
                          >{item.duplicate
                            ? "同一期有多筆扣款"
                            : "扣款金額變動"}</span
                        >
                      {/if}
                    </span>
                    <span
                      class="hidden w-16 shrink-0 text-caption text-subtle md:block"
                      >{cycle(item)}</span
                    >
                    <time
                      datetime={item.next}
                      class="hidden w-20 shrink-0 text-center text-caption font-medium md:block"
                      class:text-subtle={group.past}
                      class:text-steel={!group.past}
                      >{dateLabel(item.next, summary.today)}</time
                    >
                    <span
                      class="max-w-[38%] break-words text-right font-semibold md:w-28"
                      >{amount(item)}</span
                    >
                    <ChevronRight class="size-4 shrink-0 text-subtle" />
                  </button>
                {/each}
              </div>
            {/if}
          {/each}
        {/if}
      </div>
      {#if summary.excluded.length}
        <details>
          <summary class="cursor-pointer py-2 text-subtle"
            >已取消或排除 · {summary.excluded.length} 項</summary
          >
          {#each summary.excluded as item (item.key)}
            <div class="flex items-center justify-between gap-2">
              <span class="min-w-0 flex-1 truncate">{name(item)}</span>
              {#if item.mergedKey}{@render unlink(item.key)}{/if}
              <button
                disabled={locked}
                class="min-h-11 shrink-0 text-steel"
                onclick={() =>
                  save(item, {
                    excluded: false,
                    cancelledAt: null,
                  })}>復原</button
              >
            </div>
          {/each}
        </details>
      {/if}
      <p class="text-caption text-subtle">
        自動辨識依近 12
        個月紀錄推估，多月及年繳按月平均。預計扣款不列入實際收支。
      </p>
    </div>
  </section>
{/if}

{#if undoDistinct && prefs[undoDistinct.key]?.distinctId === undoDistinct.manualId}
  <div
    role="status"
    class="fixed inset-x-4 bottom-[calc(5rem+env(safe-area-inset-bottom))] z-40 mx-auto flex max-w-sm items-center justify-between gap-3 rounded-xl border border-white/15 bg-inverse py-1 pl-4 pr-2 text-sm text-white shadow-lg md:bottom-6 xl:left-64"
  >
    已標記為不同支出
    <button
      type="button"
      class="min-h-11 shrink-0 rounded-lg px-3 font-semibold underline underline-offset-4 hover:bg-white/10 disabled:opacity-60"
      disabled={busy}
      onclick={restoreMatch}>復原</button
    >
  </div>
{/if}

<style>
  .recurring {
    --transfer: #248279;
    --bill: #8061b1;
    --subscription: #ad6b22;
  }
  :global([data-theme="dark"]) .recurring {
    --transfer: #53c3b3;
    --bill: #b49ae8;
    --subscription: #e9ad64;
  }
</style>
