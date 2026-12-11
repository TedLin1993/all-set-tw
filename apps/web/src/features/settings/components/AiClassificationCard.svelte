<script lang="ts">
  import {
    createMutation,
    createQuery,
    useQueryClient,
  } from "@tanstack/svelte-query";
  import { Sparkles } from "@lucide/svelte";
  import Badge from "@/shared/ui/Badge.svelte";
  import Button from "@/shared/ui/Button.svelte";
  import type { ApiClient } from "@/shared/api/client";
  import { messageFromError } from "@/shared/api/client";
  import { queryKeys } from "@/shared/api/query-keys";
  import { formatDateTime, formatNumber } from "@/shared/format/financial";
  import { aiClassificationQuery } from "@/data/classification/queries";
  import type { AiClassificationStatus } from "@/data/classification/types";
  import AiClassificationConfirmDialog from "./AiClassificationConfirmDialog.svelte";

  // 設定總覽的 AI 自動分類入口：未啟用時醒目提示並可直接開啟，啟用後只顯示結果。
  let {
    api,
    demoMode = false,
    onManage,
  }: { api: ApiClient; demoMode?: boolean; onManage: () => void } = $props();

  const status = createQuery(() => aiClassificationQuery(() => api));
  const qc = useQueryClient();
  let confirming = $state(false);
  let error = $state("");
  const data = $derived(status.data);

  const enable = createMutation(() => ({
    mutationFn: () =>
      api.put<AiClassificationStatus>("/api/classification/ai", {
        enabled: true,
      }),
    onSuccess: (next) => {
      qc.setQueryData(queryKeys.aiClassification, next);
      error = "";
    },
    onError: (cause) => (error = messageFromError(cause)),
  }));

  const enabledDetail = $derived.by(() => {
    if (!data) return "";
    if (data.pausedUntil)
      return `今日 AI 額度已用完，${formatDateTime(data.pausedUntil)} 後自動繼續`;
    if (data.classifiedCount + data.undeterminedCount === 0)
      return "下次同步後開始分類新的交易";
    return `無法判斷 ${formatNumber(data.undeterminedCount)} 筆，維持原分類`;
  });

  function confirmEnable() {
    confirming = false;
    enable.mutate();
  }
</script>

{#if data?.enabled || (!data && status.isError)}
  <button
    type="button"
    class="min-w-0 rounded-xl border border-border bg-card p-[17px] text-left shadow-xs transition hover:-translate-y-0.5 hover:border-ink/20 hover:shadow-sm"
    onclick={onManage}
  >
    <div class="flex items-center justify-between gap-3">
      <h2 class="text-base font-bold">AI 自動分類</h2>
      {#if data?.enabled}<Badge variant="success">已啟用</Badge>{/if}
    </div>
    {#if data?.enabled}
      <p class="mt-1 text-xl font-bold">
        已分類 {formatNumber(data.classifiedCount)} 筆
      </p>
      <p class="mt-1 text-sm text-muted-foreground">{enabledDetail}</p>
    {:else}
      <p class="mt-1 text-sm text-muted-foreground">狀態暫時無法取得。</p>
    {/if}
    <span class="mt-3 block text-sm font-semibold text-steel">管理 →</span>
  </button>
{:else if data}
  <div
    class="min-w-0 rounded-xl border border-steel/25 bg-accent p-[17px] shadow-xs"
  >
    <div class="flex items-center justify-between gap-3">
      <h2
        class="flex items-center gap-2 text-base font-bold text-accent-foreground"
      >
        <Sparkles aria-hidden="true" class="size-[18px]" />AI 自動分類
      </h2>
      <Badge variant="outline" class="bg-card text-muted-foreground"
        >未啟用</Badge
      >
    </div>
    <p class="mt-2 text-sm leading-relaxed">
      開啟後，同步進來的交易會自動歸入餐飲、交通、購物等分類，不用逐筆手動分。
    </p>
    <Button
      variant="primary"
      size="sm"
      class="mt-3.5"
      disabled={demoMode || enable.isPending}
      onclick={() => (confirming = true)}
      >{enable.isPending ? "開啟中…" : "開啟 AI 自動分類"}</Button
    >
    {#if error}<p class="mt-2 text-sm text-coral">{error}</p>{/if}
  </div>
{:else}
  <div
    class="min-w-0 rounded-xl border border-border bg-card p-[17px] shadow-xs"
  >
    <h2 class="text-base font-bold">AI 自動分類</h2>
    <p class="mt-1 text-sm text-muted-foreground">載入中…</p>
  </div>
{/if}

<AiClassificationConfirmDialog
  action={confirming ? "enable" : null}
  onCancel={() => (confirming = false)}
  onConfirm={confirmEnable}
/>
