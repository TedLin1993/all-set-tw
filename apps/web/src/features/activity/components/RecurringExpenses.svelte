<script lang="ts">
  import { Dialog } from "bits-ui";
  import { onMount } from "svelte";
  import {
    createQuery,
    createMutation,
    useQueryClient,
  } from "@tanstack/svelte-query";
  import {
    ArrowLeft,
    X,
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
    writeRecurringPeriod,
    recurringExpensesQuery,
    updateRecurringPreference,
  } from "@/data/activity/queries";
  import {
    includesRecurringTransaction,
    recurringMatchDates,
    type RecurringExpense,
    type RecurringPeriodInput,
    type RecurringPreferences,
    type RecurringPreferenceUpdate,
    type RecurringPreference,
  } from "@taiwan-fin-hub/shared";
  import type { ApiClient } from "@/shared/api/client";
  import { formatCurrency, formatDateTime } from "@/shared/format/financial";
  import { moneyState } from "@/shared/state/money-visibility.svelte";
  import { bankAccountsQuery } from "@/data/bank/queries";
  import RecurringPicker from "./RecurringPicker.svelte";
  import RecurringEditor from "./RecurringEditor.svelte";
  import Button from "@/shared/ui/Button.svelte";
  import EmptyState from "@/shared/ui/EmptyState.svelte";
  import type { RecurringSource } from "../model/types";
  let {
    api,
    source,
  }: {
    api: ApiClient;
    source?: RecurringSource;
  } = $props();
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
  const linked = $derived.by(() => {
    if (!source || !summary) return;
    const id = source.transaction.id;
    return [...summary.active, ...summary.paused, ...summary.excluded].find(
      (item) => includesRecurringTransaction(item, id),
    );
  });
  const selected = $derived(
    summary?.active.find((i) => i.key === opened) ??
      summary?.paused.find((i) => i.key === opened) ??
      summary?.excluded.find((i) => i.key === opened),
  );
  let trigger: HTMLElement | undefined;
  let creating = $state(false);
  let picking = $state(false);
  let picked = $state<RecurringSource>();
  const matchDates = $derived(
    selected && picked ? recurringMatchDates(selected, picked.date) : undefined,
  );
  let searchText = $state("");
  function chooseSource(value?: RecurringSource) {
    picked = value;
    picking = false;
    manualMutation.reset();
  }
  const accounts = createQuery(() => ({
    ...bankAccountsQuery(() => api),
    enabled: (creating && !picking) || !!selected,
  }));
  const accountNames = $derived(
    new Map(
      (accounts.data ?? []).map((account) => [
        account.id,
        [account.institutionName, account.accountName, account.accountLast4]
          .filter(Boolean)
          .join(" · "),
      ]),
    ),
  );
  let deleting = $state(false);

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
      if (opened === update.key) closeDetail();
    },
  }));
  const analysis = createMutation(() => ({
    mutationFn: () => analyzeRecurringExpenses(api),
    onSuccess: async (data) => {
      await client.cancelQueries({ queryKey: query.queryKey });
      client.setQueryData(query.queryKey, data);
      opened = "";
    },
  }));
  const manualMutation = createMutation(() => ({
    mutationFn: async (change: Parameters<typeof writeManualRecurring>[1]) => {
      await writeManualRecurring(api, change);
    },
    onError: () => {
      if (source || picked)
        void client.invalidateQueries({ queryKey: query.queryKey });
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: query.queryKey });
      closeDetail();
    },
  }));
  const decision = createMutation(() => ({
    mutationFn: (input: RecurringPeriodInput) =>
      writeRecurringPeriod(api, input),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: query.queryKey });
      closeDetail();
    },
  }));
  const busy = $derived(
    decision.isPending ||
      mutation.isPending ||
      analysis.isPending ||
      manualMutation.isPending,
  );
  const showing = $derived(creating || !!selected);
  function closeDetail() {
    creating = false;
    picking = false;
    picked = undefined;
    searchText = "";
    opened = "";
    deleting = false;
  }
  export function dismissDialog() {
    if (!showing) return false;
    closeDetail();
    return true;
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
  function open(button: HTMLElement, item?: RecurringExpense) {
    trigger = button;
    manualMutation.reset();
    decision.reset();
    mutation.reset();
    opened = item?.key ?? "";
    creating = !item;
    picking = !item && !source;
    deleting = false;
  }
  function cycle(item: RecurringExpense) {
    return item.interval === 12
      ? "每年"
      : item.interval === 6
        ? "每半年"
        : ["", "每月", "每兩個月", "每季"][item.interval];
  }
  function formatMoney(value: number, currency = "TWD") {
    return formatCurrency(value, currency).replace("NT$", "$");
  }
  function amount(item: RecurringExpense) {
    return (
      (item.variable ? "約 " : "") + formatMoney(item.amount, item.currency)
    );
  }
  function monthlyAmount(item: RecurringExpense) {
    const monthly = item.amount / item.interval;
    const value =
      item.currency === "TWD" ? monthly : Math.round(monthly * 100) / 100;
    return (item.variable ? "約 " : "") + formatMoney(value, item.currency);
  }
</script>

{#snippet unlink(item: RecurringExpense)}
  <button
    class="min-h-11 shrink-0 font-medium text-steel"
    disabled={busy}
    onclick={() =>
      mutation.mutate({
        key: item.key,
        changes: {
          manualId: null,
          ...(item.sourceTransactionId && { distinctId: item.mergedKey }),
        },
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
{#if !source && summary && !importing}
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
        disabled={busy}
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
        disabled={busy}
        aria-haspopup="dialog"
        onclick={(event) => open(event.currentTarget)}
        ><Plus class="size-4" />新增</button
      >
    </div>
  </div>
  {#if analysis.isError}<p role="alert" class="text-caption">
      重新分析失敗，仍顯示上次的結果。請稍後再試。
    </p>{/if}
{/if}
{#if !showing && (manualMutation.isError || mutation.isError)}<p
    role="alert"
    class="text-coral"
  >
    定期支出未儲存，請確認資料後重試。
  </p>{/if}
{#if source}
  <div class="flex items-center justify-between gap-4 py-4">
    <div class="min-w-0">
      <p class="font-semibold">定期支出</p>
      {#if linked}
        <p class="mt-1 break-words text-caption text-subtle">{name(linked)}</p>
      {/if}
    </div>
    {#if expenses.isError}
      <button
        class="min-h-11 text-sm text-steel"
        onclick={() => expenses.refetch()}>讀取失敗，重試</button
      >
    {:else if summary && !importing}
      <Button
        variant="outline"
        class="h-11 shrink-0 whitespace-nowrap"
        aria-haspopup="dialog"
        disabled={busy}
        onclick={(event: MouseEvent & { currentTarget: HTMLButtonElement }) =>
          open(event.currentTarget, linked)}
        >{linked ? "查看定期支出" : "設為定期支出"}</Button
      >
    {:else}
      <span class="text-caption text-subtle">讀取中…</span>
    {/if}
  </div>
{:else if importing || expenses.isPending}
  <EmptyState title="整理定期支出中" body="正在讀取定期支出與扣款紀錄。" />
{:else if !summary}
  <p role="alert">
    無法取得定期支出。<button
      class="text-steel underline"
      onclick={() => expenses.refetch()}>重試</button
    >
  </p>
{:else if !summary.active.length && !summary.paused.length && !summary.excluded.length}
  <EmptyState
    title="尚未找到定期支出"
    body="近 12 個月內，至少有三期規律扣款後，會在這裡顯示。"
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
            {formatMoney(summary.monthly)}
          </p>
          <p class="mt-1 text-xs text-subtle sm:text-caption">
            全年預估 {formatMoney(summary.monthly * 12)}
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
            {formatMoney(summary.remaining)}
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
              >{formatMoney(summary.totals[kind.label])}</span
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
                disabled={busy}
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
                disabled={busy}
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
              <p class="font-semibold">{monthlyAmount(item)}</p>
              <p class="text-caption">
                {item.sourceConflict
                  ? "同一筆扣款已有其他設定，這項暫不計入預估。"
                  : item.matchOnly
                    ? "扣款規律已無法確認，暫不計入預估。"
                    : "連續兩期未見扣款，暫不計入預估。"}
              </p>
            </div>
            <button
              class="min-h-11 shrink-0 font-semibold"
              disabled={busy}
              aria-haspopup="dialog"
              onclick={(event) => open(event.currentTarget, item)}
              >查看 ›</button
            >
          </div>
        </div>
      {/each}
      <div>
        {#each groups as group}
          {@const GroupIcon = group.icon}
          {#if group.items.length}
            <div class="mb-6 last:mb-0">
              <h3 class="mb-2 flex items-center gap-2 text-base font-semibold">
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
                <span
                  class="ml-auto mr-6.5 text-caption font-medium text-subtle md:mr-10"
                >
                  每月平均
                </span>
              </h3>
              {#each group.items as item (item.key)}
                {@const kind =
                  kinds.find((k) => k.label === item.kind) ?? kinds[2]}
                {@const Icon = kind.icon}
                <button
                  class="flex w-full min-w-0 items-center gap-2.5 border-b border-ink/10 py-3 text-left hover:bg-ink/5 md:gap-4 md:px-2"
                  disabled={busy}
                  aria-haspopup="dialog"
                  onclick={(event) => open(event.currentTarget, item)}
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
                      </time>{item.kind}{item.mergedKey
                        ? " · 已合併"
                        : item.manual
                          ? " · 手動"
                          : ""}
                    </span>
                    {#if item.priceChanged}
                      <span class="text-caption text-amber-700"
                        >扣款金額變動</span
                      >
                    {/if}
                  </span>
                  <time
                    datetime={item.next}
                    class="hidden w-20 shrink-0 text-center text-caption font-medium md:block"
                    class:text-subtle={group.past}
                    class:text-steel={!group.past}
                    >{dateLabel(item.next, summary.today)}</time
                  >
                  <span
                    class="min-w-0 max-w-[48%] break-words text-right md:w-48"
                  >
                    <span class="text-base font-semibold">
                      {monthlyAmount(item)}
                    </span>
                    {#if item.interval > 1}
                      <span class="mt-0.5 block text-caption text-subtle">
                        {cycle(item)}
                        {amount(item)}
                      </span>
                    {/if}
                  </span>
                  <ChevronRight class="size-4 shrink-0 text-subtle" />
                </button>
              {/each}
            </div>
          {/if}
        {/each}
      </div>
      {#if summary.excluded.length}
        <details>
          <summary class="cursor-pointer py-2 text-subtle"
            >已取消或排除 · {summary.excluded.length} 項</summary
          >
          {#each summary.excluded as item (item.key)}
            <div class="flex items-center justify-between gap-2">
              <span class="min-w-0 flex-1 truncate">{name(item)}</span>
              <span class="font-semibold">
                {monthlyAmount(item)}
              </span>
              {#if item.mergedKey}{@render unlink(item)}{/if}
              <button
                disabled={busy}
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

<Dialog.Root
  open={showing}
  onOpenChange={(value) => {
    if (!value) dismissDialog();
  }}
>
  <Dialog.Portal>
    <Dialog.Overlay class="fixed inset-0 z-[70] bg-inverse/45" />
    <Dialog.Content
      class="recurring-dialog fixed inset-x-0 bottom-0 z-[70] flex max-h-[92dvh] flex-col overflow-hidden rounded-t-2xl border border-border bg-card text-sm text-ink shadow-2xl outline-none md:inset-auto md:left-1/2 md:top-1/2 md:max-h-[85dvh] md:w-[32rem] md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-2xl"
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        trigger?.focus({ preventScroll: true });
      }}
    >
      <div
        class="flex shrink-0 items-center gap-3 border-b border-ink/10 py-2 pl-5 pr-3"
      >
        {#if selected && (picking || picked)}
          <button
            class="grid size-10 place-items-center rounded-full hover:bg-ink/5"
            aria-label="返回"
            disabled={busy}
            onclick={() => {
              picking = !!picked;
              picked = undefined;
              decision.reset();
            }}><ArrowLeft class="size-5" /></button
          >
        {:else if creating && !source && !picking}
          <button
            class="grid size-10 place-items-center rounded-full hover:bg-ink/5"
            aria-label="返回選擇支出"
            disabled={busy}
            onclick={() => (picking = true)}
            ><ArrowLeft class="size-5" /></button
          >
        {/if}
        <div class="min-w-0 flex-1">
          <Dialog.Title class="truncate text-lg font-semibold"
            >{selected ? name(selected) : "新增定期支出"}</Dialog.Title
          >
          <Dialog.Description class="text-caption text-steel"
            >{selected && (picking || picked)
              ? matchDates
                ? "配對期別 · " + matchDates.due
                : "手動配對"
              : picking
                ? "選擇一筆支出"
                : creating && (source || picked)
                  ? "從活動建立"
                  : !selected || selected.manual
                    ? "手動新增"
                    : selected.mergedKey
                      ? "自動偵測 · 已合併"
                      : "自動偵測"}</Dialog.Description
          >
        </div>
        <Dialog.Close
          aria-label="關閉"
          class="grid size-11 place-items-center rounded-full hover:bg-ink/5"
          ><X class="size-5" /></Dialog.Close
        >
      </div>
      {#if summary && picking}
        <RecurringPicker
          {api}
          {summary}
          matchCurrency={selected?.currency}
          bind:searchText
          onChoose={chooseSource}
        />
      {:else if selected && picked && matchDates}
        <div class="space-y-3 px-5 py-5">
          <p class="font-semibold break-words">{picked.name}</p>
          <p>
            {picked.date} · {formatMoney(
              -picked.transaction.amount,
              picked.transaction.currency,
            )}
          </p>
          <p class="text-caption text-subtle">
            {accountNames.get(picked.transaction.accountId)}
          </p>
          <p class="font-medium">配對後下次扣款日 {matchDates.next}</p>
          {#if decision.isError}<p role="alert" class="text-coral">
              無法配對，請重新確認交易及扣款期別。
            </p>{/if}
          <Button
            disabled={busy}
            onclick={() =>
              decision.mutate({
                key: selected.key,
                due: matchDates!.due,
                transactionId: picked!.transaction.id,
              })}>確認配對</Button
          >
        </div>
      {:else if summary && showing}
        {@const initial = selected
          ? { ...selected, name: name(selected) }
          : undefined}
        {#key JSON.stringify( [initial?.key, initial?.name, initial?.kind, initial?.amount, initial?.interval, initial?.next, initial?.anchor, initial?.accountId] )}
          <RecurringEditor
            item={initial}
            source={creating ? (source ?? picked) : undefined}
            accounts={accounts.data ?? []}
            today={summary.today}
            {busy}
            {deleting}
            failed={manualMutation.isError || mutation.isError}
            cancel={closeDetail}
            submitPreference={save}
            submitManual={(input) =>
              manualMutation.mutate({ input, id: selected?.key })}
          >
            {#snippet overview()}
              {#if selected}
                <p class="mb-3 rounded-xl bg-steel/10 p-3 font-medium text-ink">
                  <span class="text-base font-semibold">
                    平均每月 {monthlyAmount(selected)}
                  </span>
                  <span class="mt-1 block text-caption text-subtle">
                    {#if selected.sourceConflict}
                      這筆扣款有多份設定，請保留需要的項目並刪除重複設定。
                    {:else if selected.stopped}
                      扣款待確認 · 最後扣款 {selected.history[0].date} · {formatMoney(
                        selected.history[0].amount,
                        selected.currency,
                      )}
                    {:else}
                      {#if selected.interval > 1}
                        {cycle(selected)} {amount(selected)} ·
                      {/if}
                      預計扣款 {selected.next}
                    {/if}
                  </span>
                </p>
                {#if selected.priceChanged}
                  <p class="mt-2 text-amber-700">
                    本期扣款金額變動，上期為 {formatMoney(
                      selected.history[1].amount,
                      selected.currency,
                    )}。
                  </p>
                {/if}
              {/if}
            {/snippet}
            {#snippet children()}
              {#if selected}
                <div class="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
                  {#if !summary.excluded.includes(selected) && !selected.sourceConflict && !deleting}
                    <div
                      class="flex w-full flex-wrap items-center gap-x-4 border-b border-ink/10 pb-1"
                    >
                      {#if !selected.matchOnly}<button
                          class="min-h-11 font-semibold text-steel"
                          disabled={busy}
                          onclick={() => {
                            decision.reset();
                            picking = true;
                          }}>手動配對</button
                        >
                      {/if}
                      {#if selected.lastDecision}
                        {@const last = selected.lastDecision}
                        <button
                          class="min-h-11 text-caption text-subtle"
                          disabled={busy}
                          onclick={() =>
                            decision.mutate({ ...last, undo: true })}
                          >解除 {last.due.slice(5)} 配對</button
                        >
                      {/if}
                    </div>
                    {#if decision.isError}<p role="alert" class="text-coral">
                        無法更新本期，請重新整理後再試。
                      </p>{/if}
                  {/if}
                  {#if summary.excluded.includes(selected)}
                    <button
                      class="min-h-11 font-semibold text-steel"
                      disabled={busy}
                      onclick={() =>
                        save(selected, { excluded: false, cancelledAt: null })}
                      >復原這項定期支出</button
                    >
                  {:else if selected.manual}
                    {#if deleting}
                      <p class="w-full">確定刪除這項手動支出？</p>
                      <button disabled={busy} onclick={() => (deleting = false)}
                        >保留支出</button
                      >
                      <button
                        class="min-h-11 text-coral"
                        disabled={busy}
                        onclick={() =>
                          manualMutation.mutate({
                            id: selected.key,
                            input: null,
                          })}>確認刪除</button
                      >
                    {:else}<button
                        class="min-h-11 text-coral"
                        disabled={busy}
                        onclick={() => (deleting = true)}>刪除支出</button
                      >{/if}
                  {:else if selected.stopped}
                    <button
                      disabled={busy}
                      class="min-h-11 font-semibold text-steel"
                      onclick={() =>
                        save(selected, {
                          cancelledAt: selected.history[0].date,
                        })}>確認已取消</button
                    >
                    {#if selected.mergedKey}{@render unlink(selected)}{/if}
                  {:else}
                    {#if selected.mergedKey}{@render unlink(selected)}{/if}
                    <button
                      disabled={busy}
                      class="min-h-11 text-coral"
                      onclick={() => save(selected, { excluded: true })}
                      >排除這項支出</button
                    >
                  {/if}
                </div>
                {#if selected.history.length}
                  {@const charges = [
                    ...selected.history,
                    ...(selected.additionalCharges ?? []),
                  ].sort((a, b) => b.date.localeCompare(a.date))}
                  <h4 class="mt-5 font-semibold">
                    扣款紀錄 · {selected.history.length} 期{#if selected.additionalCharges?.length}，共
                      {charges.length} 筆{/if}
                  </h4>
                  {#if selected.duplicate}
                    <p class="mt-1 text-caption text-subtle">
                      {#if selected.additionalCharges?.length}
                        每期只採用一筆扣款計算預估。
                      {:else}
                        重新分析後可查看同一期的其他扣款。
                      {/if}
                    </p>
                  {/if}
                  {#each charges as charge}
                    {@const accountId = charge.accountId ?? selected.accountId}
                    <div
                      class="flex justify-between border-b border-ink/10 py-3"
                    >
                      <span class="min-w-0 pr-2">
                        <time datetime={charge.date}>{charge.date}</time
                        >{charge.pending ? " · 待入帳" : ""}
                        {#if accountId && accountNames.get(accountId)}
                          <span class="block text-caption text-subtle"
                            >{accountNames.get(accountId)}</span
                          >
                        {/if}
                      </span><strong
                        >{formatMoney(
                          charge.amount,
                          charge.currency ?? selected.currency,
                        )}</strong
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
              {/if}
            {/snippet}
          </RecurringEditor>
        {/key}
      {/if}
    </Dialog.Content>
  </Dialog.Portal>
</Dialog.Root>

<style>
  @media (width < 744px) and (prefers-reduced-motion: no-preference) {
    :global(.recurring-dialog) {
      transition: transform 180ms ease-out;
      @starting-style {
        transform: translateY(100%);
      }
    }
  }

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
