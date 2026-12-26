<script lang="ts">
  import { ChevronDown, CreditCard, House, Repeat2 } from "@lucide/svelte";
  import {
    collectPaymentReminders,
    type BankAccountResponse,
    type CreditCardBillResponse,
    type PaymentReminder,
    type RecurringExpensesResponse,
  } from "@taiwan-fin-hub/shared";
  import { formatCurrency } from "@/shared/format/financial";

  let {
    today,
    accounts,
    bills,
    rates,
    recurring,
    loading,
    failed,
    openRecurring,
    openPayment,
  }: {
    today: string;
    accounts: BankAccountResponse[];
    bills?: CreditCardBillResponse[];
    rates: Record<string, number>;
    recurring?: RecurringExpensesResponse;
    loading: boolean;
    failed: boolean;
    openRecurring: () => void;
    openPayment: (accountId: string, dueDate: string) => void;
  } = $props();

  const days = 10;

  function status(item: PaymentReminder, includesRecurring: boolean) {
    if (item.state === "collection_failed") return "扣款未完成";
    if (item.stale) return "資料已過期，請確認";
    if (item.shortfall != null)
      return `扣款帳戶${item.estimatedBalance || includesRecurring ? "預估" : ""}差 ${formatCurrency(item.shortfall, item.paymentAccount?.currency)}`;
    if (item.balanceCheck === "covered") return "扣款帳戶餘額足夠";
    if (item.balanceCheck === "stale") return "扣款帳戶餘額待更新";
    if (item.balanceCheck === "not_set") return "未設定扣款帳戶";
    return "扣款帳戶餘額待確認";
  }

  function balanceNote(item: PaymentReminder) {
    const unknown =
      item.kind === "card" &&
      item.state !== "confirm" &&
      item.paidAmount == null;
    if (
      item.estimatedBalance &&
      (item.balanceCheck === "covered" || item.balanceCheck === "insufficient")
    )
      return unknown ? "已繳金額未知，按全額估算" : "同帳戶部分卡費按全額估算";
    return unknown ? "待繳 · 已繳金額未知" : "";
  }

  const rows = $derived.by(() => {
    const start = Date.parse(today);
    const byId = new Map(accounts.map((account) => [account.id, account]));
    const upcoming = (recurring?.active ?? []).filter((item) => {
      const offset = (Date.parse(item.next) - start) / 86400000;
      return (
        offset >= 0 &&
        offset <= days &&
        (!item.accountId || byId.get(item.accountId)?.accountType !== "credit")
      );
    });
    const { reminders, covered, recurringShortfalls } = collectPaymentReminders(
      accounts,
      bills ?? [],
      new Date(),
      rates,
      days,
      upcoming,
    );
    const payments = [...reminders, ...covered].map((item) => ({
      key: "bank:" + item.accountId,
      action: item.kind === "card" ? "查看信用卡帳單" : "查看貸款明細",
      open: () => openPayment(item.accountId, item.dueDate!),
      date: item.dueDate!,
      offset: item.daysUntilDue!,
      name: item.name,
      amount: item.amount ?? item.statementAmount,
      currency: item.currency,
      variable: false,
      label: item.kind === "loan" ? "預計扣款" : "",
      icon: item.kind === "card" ? CreditCard : House,
      warning: item.state === "collection_failed" || item.shortfall != null,
      status: status(
        item,
        !!item.paymentAccount &&
          !!recurringShortfalls?.has(item.paymentAccount.id),
      ),
      detail: [
        item.kind === "card" && item.amount != null
          ? `剩餘應繳 ${formatCurrency(item.amount, item.currency)}`
          : item.kind === "card" &&
            item.statementAmount != null &&
            `帳單金額 ${formatCurrency(item.statementAmount, item.currency)}`,
        item.paymentAccount && `扣款帳戶 ${item.paymentAccount.name}`,
        item.amount != null &&
          item.statementAmount != null &&
          item.paidAmount != null &&
          item.paidAmount > 0 &&
          `本期帳單 ${formatCurrency(item.statementAmount, item.currency)}`,
        item.paidAmount != null &&
          item.paidAmount > 0 &&
          `已繳 ${formatCurrency(item.paidAmount, item.currency)}`,
        item.kind === "card" && item.state === "confirm" && "請確認繳款狀態",
        balanceNote(item),
        item.shortfall != null && "差額按同帳戶即將付款合計",
      ]
        .filter(Boolean)
        .join(" · "),
    }));
    for (const item of upcoming) {
      const account = item.accountId ? byId.get(item.accountId) : undefined;
      const shortfall = account && recurringShortfalls?.get(account.id);
      const offset = (Date.parse(item.next) - start) / 86400000;
      payments.push({
        key: "recurring:" + item.key,
        action: "管理定期支出",
        open: openRecurring,
        date: item.next,
        offset,
        name: recurring?.preferences[item.key]?.name || item.name,
        amount: item.amount,
        currency: item.currency,
        variable: item.variable,
        label: "",
        icon: Repeat2,
        warning: shortfall != null,
        status:
          shortfall != null
            ? `扣款帳戶預估差 ${formatCurrency(shortfall, account?.currency)}`
            : `${item.kind} · 定期支出`,
        detail: [
          [
            account?.institutionName,
            account?.accountName,
            account?.accountLast4,
          ]
            .filter(Boolean)
            .join(" ") || "未指定扣款帳戶",
          shortfall != null && "差額按同帳戶即將付款合計",
          item.interval === 1 ? "每月" : `每 ${item.interval} 個月`,
          item.variable ? "日期與金額為預估" : "日期為預估",
        ]
          .filter(Boolean)
          .join(" · "),
      });
    }
    return payments.sort((a, b) => a.offset - b.offset);
  });
</script>

<section aria-label="即將付款" class="@container min-w-0">
  <div class="mb-3 flex items-baseline gap-2">
    <h2 class="text-base font-semibold">即將付款</h2>
    <span class="text-caption text-subtle"
      >{days} 天內{loading || failed ? "" : ` · 共 ${rows.length} 筆`}</span
    >
  </div>
  <div
    class="divide-y divide-ink/10 rounded-2xl border border-ink/10 bg-card px-3 @xl:px-6"
  >
    {#if loading}
      <p class="py-5 text-sm text-subtle">載入付款資料中…</p>
    {:else}
      {#if failed}
        <p class="py-4 text-sm text-subtle">
          部分付款資料暫時無法取得，清單可能不完整。
        </p>
      {/if}
      {#each rows as row (row.key)}
        {@const Icon = row.icon}
        {@const date = row.date.slice(5).replace("-", "/")}
        <details class="group">
          <summary
            class="flex cursor-pointer list-none items-center gap-2 py-3.5 text-sm hover:text-steel @xl:gap-4 [&::-webkit-details-marker]:hidden"
          >
            <time
              datetime={row.date}
              class="grid w-12 shrink-0 gap-1 whitespace-nowrap font-medium tabular-nums text-steel @xl:w-14"
            >
              {row.offset === 0 ? "今天" : row.offset === 1 ? "明天" : date}
              <span class="text-caption font-normal text-subtle"
                >{row.offset < 2 ? date : `${row.offset} 天後`}</span
              >
            </time>
            <Icon class="hidden size-5 shrink-0 text-steel @md:block" />
            <span class="grid min-w-0 gap-1 wrap-anywhere">
              <span class="font-semibold">{row.name}</span>
              <span
                class="text-caption {row.warning
                  ? 'text-red-700 dark:text-red-400'
                  : 'text-subtle'}">{row.status}</span
              >
            </span>
            <span
              class="ml-auto grid max-w-[43%] shrink-0 gap-1 text-right tabular-nums"
            >
              <span class="font-semibold wrap-anywhere"
                >{row.amount == null
                  ? "—"
                  : (row.variable ? "約 " : "") +
                    formatCurrency(row.amount, row.currency)}</span
              >
              {#if row.amount == null || row.label}
                <span class="text-caption text-subtle"
                  >{row.amount == null ? "金額未知" : row.label}</span
                >
              {/if}
            </span>
            <ChevronDown
              class="size-4 shrink-0 text-subtle group-open:rotate-180"
            />
          </summary>
          <div class="pl-13 text-caption @xl:pl-18">
            {#if row.detail}<p
                class="leading-relaxed wrap-anywhere text-subtle"
              >
                {row.detail}
              </p>{/if}
            <button
              type="button"
              class="min-h-11 font-medium text-steel hover:underline"
              onclick={row.open}>{row.action} →</button
            >
          </div>
        </details>
      {:else}
        {#if !failed}<p class="py-5 text-sm text-subtle">
            {days} 天內沒有即將付款的項目。
          </p>{/if}
      {/each}
    {/if}
  </div>
</section>
