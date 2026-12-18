<script lang="ts">
  import { untrack, type Snippet } from "svelte";
  import {
    nextRecurringDue,
    RECURRING_KINDS,
    RECURRING_INTERVALS,
    type BankAccountResponse,
    type RecurringExpense,
    type ManualRecurringInput,
    type RecurringPreference,
  } from "@taiwan-fin-hub/shared";
  import Input from "@/shared/ui/Input.svelte";
  import type { RecurringSource } from "../model/types";
  let {
    item,
    source,
    accounts,
    today,
    busy,
    submitManual,
    submitPreference,
    cancel,
    overview,
    children,
    deleting,
    failed,
  }: {
    item?: RecurringExpense;
    source?: RecurringSource;
    accounts: BankAccountResponse[];
    today: string;
    busy: boolean;
    submitManual: (value: ManualRecurringInput) => void;
    submitPreference: (
      item: RecurringExpense,
      changes: Pick<RecurringPreference, "name" | "kind">,
    ) => void;
    cancel: () => void;
    overview: Snippet;
    children: Snippet;
    deleting: boolean;
    failed: boolean;
  } = $props();
  const formId = $props.id();
  const initial = untrack(() => item);
  const draft = untrack(() => source);
  const chargeDate =
    draft?.date ??
    initial?.history.find(
      (row) => row.transactionId === initial.sourceTransactionId,
    )?.date;
  const currency = draft?.transaction.currency ?? initial?.currency ?? "TWD";
  const manual = !initial || initial.manual;
  let name = $state(initial?.name ?? draft?.name.slice(0, 80) ?? "");
  let amount = $state<number | undefined>(
    initial?.amount ?? (draft ? -draft.transaction.amount : undefined),
  );
  let interval = $state(initial?.interval ?? 1);
  let kind = $state<ManualRecurringInput["kind"]>(initial?.kind ?? "訂閱服務");
  let next = $derived(
    chargeDate &&
      (draft || (initial?.anchor === chargeDate && !initial.lastDecision))
      ? nextRecurringDue(chargeDate, interval, today, true)
      : (initial?.next ?? today),
  );
  let accountId = $state(
    initial?.accountId ?? draft?.transaction.accountId ?? "",
  );
  const labels: Record<number, string> = {
    1: "每月",
    2: "每兩個月",
    3: "每季",
    6: "每半年",
    12: "每年",
  };
  const changed = $derived(
    !initial ||
      name.trim() !== initial.name ||
      kind !== initial.kind ||
      (initial.manual &&
        (amount !== initial.amount ||
          interval !== initial.interval ||
          next !== initial.next ||
          accountId !== (initial.accountId ?? ""))),
  );
  function save(event: SubmitEvent) {
    event.preventDefault();
    if (!changed || !name.trim() || busy || deleting) return;
    if (initial && !initial.manual) {
      const changes: Pick<RecurringPreference, "name" | "kind"> = {};
      if (name.trim() !== initial.name) changes.name = name.trim();
      if (kind !== initial.kind) changes.kind = kind;

      return submitPreference(initial, changes);
    }
    if (!amount) return;
    submitManual({
      name: name.trim(),
      amount,
      kind,
      interval,
      ...(draft && { transactionId: draft.transaction.id }),
      next:
        chargeDate &&
        next === nextRecurringDue(chargeDate, interval, today, true)
          ? chargeDate
          : next === initial?.next && interval === initial.interval
            ? (initial.anchor ?? next)
            : next,
      accountId: accountId || null,
    });
  }
</script>

<div class="min-h-0 overflow-y-auto overscroll-contain px-5 py-4">
  {@render overview()}
  <form
    id={formId}
    aria-label={!manual
      ? "編輯追蹤設定"
      : initial
        ? "編輯定期支出"
        : "新增定期支出"}
    onsubmit={save}
  >
    <p class="mb-4 text-caption text-subtle">
      {manual
        ? "僅用於支出預估，不會建立交易。"
        : "金額、週期和下次扣款日會依交易紀錄自動更新。"}
    </p>
    <fieldset
      disabled={busy || deleting}
      class="grid min-w-0 grid-cols-2 gap-3"
    >
      <label class="col-span-2"
        >定期支出名稱<Input
          required
          maxlength="80"
          class="mt-1 text-base"
          bind:value={name}
        /></label
      >
      {#if manual}<label class="col-span-2">
          每期金額（{currency === "TWD" ? "$" : currency}）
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
          >{#each RECURRING_KINDS as label}<option>{label}</option
            >{/each}</select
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
          >扣款帳戶{chargeDate ? "" : "（選填）"}<select
            disabled={!!chargeDate}
            bind:value={accountId}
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
    </fieldset>
  </form>
  {@render children()}
</div>
<div
  class="shrink-0 border-t border-ink/10 px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
>
  {#if failed}<p role="alert" class="mb-2 text-coral">
      定期支出未儲存，請確認資料後重試。
    </p>{/if}
  <div class="flex justify-end gap-3">
    <button
      type="button"
      disabled={busy}
      class="min-h-11 rounded-lg px-5 text-steel hover:bg-ink/5"
      onclick={cancel}>取消</button
    >
    <button
      form={formId}
      type="submit"
      disabled={busy ||
        deleting ||
        !changed ||
        !name.trim() ||
        (manual && (!amount || !next))}
      class="min-h-11 rounded-lg bg-steel-solid px-5 font-medium text-white disabled:opacity-50"
      >{initial ? "儲存變更" : "新增支出"}</button
    >
  </div>
</div>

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
