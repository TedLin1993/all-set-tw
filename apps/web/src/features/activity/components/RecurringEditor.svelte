<script lang="ts">
  import { untrack } from "svelte";
  import {
    RECURRING_KINDS,
    RECURRING_INTERVALS,
    type BankAccountResponse,
    type RecurringExpense,
    type ManualRecurringInput,
    type RecurringPreference,
  } from "@taiwan-fin-hub/shared";
  import Input from "@/shared/ui/Input.svelte";
  let {
    item,
    accounts,
    today,
    busy,
    submitManual,
    submitPreference,
    cancel,
  }: {
    item?: RecurringExpense;
    accounts: BankAccountResponse[];
    today: string;
    busy: boolean;
    submitManual: (value: ManualRecurringInput) => void;
    submitPreference: (
      item: RecurringExpense,
      changes: Pick<RecurringPreference, "name" | "kind">,
    ) => void;
    cancel: () => void;
  } = $props();
  const initial = untrack(() => item);
  const manual = !initial || initial.manual;
  let name = $state(initial?.name ?? "");
  let amount = $state<number | undefined>(initial?.amount);
  let interval = $state(initial?.interval ?? 1);
  let kind = $state<ManualRecurringInput["kind"]>(initial?.kind ?? "訂閱服務");
  let next = $state(untrack(() => initial?.next ?? today));
  let accountId = $state(initial?.accountId ?? "");
  const labels: Record<number, string> = {
    1: "每月",
    2: "每兩個月",
    3: "每季",
    6: "每半年",
    12: "每年",
  };
  const changed = $derived(
    !initial ||
      name !== initial.name ||
      kind !== initial.kind ||
      (initial.manual &&
        (amount !== initial.amount ||
          interval !== initial.interval ||
          next !== initial.next ||
          accountId !== (initial.accountId ?? ""))),
  );
  function discardChanges() {
    if (!initial) return cancel();
    amount = initial.amount;
    interval = initial.interval;
    next = initial.next;
    accountId = initial.accountId ?? "";
    name = initial.name;
    kind = initial.kind;
  }
  function save(event: SubmitEvent) {
    event.preventDefault();
    if (!changed || !name.trim() || busy) return;
    if (initial && !initial.manual) {
      const changes: Pick<RecurringPreference, "name" | "kind"> = {};
      if (name.trim() !== initial.name) changes.name = name.trim();
      if (kind !== initial.kind) changes.kind = kind;
      if (!Object.keys(changes).length) return discardChanges();
      return submitPreference(initial, changes);
    }
    if (!amount) return;
    submitManual({
      name: name.trim(),
      amount,
      kind,
      interval,
      next:
        next === initial?.next && interval === initial.interval
          ? (initial.anchor ?? next)
          : next,
      accountId: accountId || null,
    });
  }
</script>

<form
  aria-label={!manual
    ? "編輯追蹤設定"
    : initial
      ? "編輯定期支出"
      : "新增定期支出"}
  class="rounded-xl border border-ink/10 bg-card p-4 text-sm sm:p-6"
  onsubmit={save}
>
  {#if !initial}<h3 class="mb-1 text-base font-semibold">新增定期支出</h3>{/if}
  <p class="mb-4 text-caption text-subtle">
    {manual
      ? "僅用於支出預估，不會建立交易。"
      : "金額、週期和下次扣款日會依交易紀錄自動更新。"}
  </p>
  <fieldset disabled={busy} class="grid min-w-0 grid-cols-2 gap-3">
    <label class="col-span-2"
      >定期支出名稱<Input
        required
        maxlength="80"
        class="mt-1 text-base"
        bind:value={name}
      /></label
    >
    {#if manual}<label class="col-span-2">
        每期金額（NT$）
        <Input
          required
          type="number"
          min="0.000001"
          step="any"
          inputmode="decimal"
          class="mt-1 text-base"
          bind:value={amount}
        />
      </label>
    {/if}
    <label class:col-span-2={!manual}
      >類型<select bind:value={kind}
        >{#each RECURRING_KINDS as label}<option>{label}</option>{/each}</select
      ></label
    >
    {#if manual}<label
        >週期<select bind:value={interval}
          >{#each RECURRING_INTERVALS as months}<option value={months}
              >{labels[months]}</option
            >{/each}</select
        ></label
      >
      <label class="col-span-2"
        >下次扣款日<Input
          required
          type="date"
          class="mt-1 min-w-0 text-base"
          bind:value={next}
        /></label
      >
      <label class="col-span-2"
        >扣款帳戶（選填）<select bind:value={accountId}
          ><option value="">未指定</option>
          {#if accountId && !accounts.some((a) => a.id === accountId)}<option
              value={accountId}>原扣款帳戶</option
            >{/if}
          {#each accounts as account}<option value={account.id}
              >{[
                account.institutionName,
                account.accountName,
                account.accountLast4,
              ]
                .filter(Boolean)
                .join(" · ") || account.sourceId}</option
            >{/each}</select
        ></label
      >
    {/if}
    {#if changed}
      <div class="col-span-2 flex justify-end gap-4 pt-2">
        <button type="button" class="px-2 text-steel" onclick={discardChanges}
          >取消</button
        ><button
          disabled={!name.trim()}
          class="min-h-11 rounded-lg bg-steel-solid px-5 text-white disabled:opacity-50"
          >{initial ? "儲存變更" : "新增支出"}</button
        >
      </div>
    {/if}
  </fieldset>
</form>

<style>
  label {
    min-width: 0;
  }
  select {
    display: block;
    width: 100%;
    height: 2.5rem;
    margin-top: 0.25rem;
    border: 1px solid var(--color-input);
    border-radius: 0.375rem;
    background: var(--color-paper);
    padding: 0 0.5rem;
    font-size: 1rem;
  }
</style>
