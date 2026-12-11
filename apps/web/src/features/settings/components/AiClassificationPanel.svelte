<script lang="ts">
  import {
    createMutation,
    createQuery,
    useQueryClient,
  } from "@tanstack/svelte-query";
  import Card from "@/shared/ui/Card.svelte";
  import CardHeader from "@/shared/ui/CardHeader.svelte";
  import CardContent from "@/shared/ui/CardContent.svelte";
  import Button from "@/shared/ui/Button.svelte";
  import Switch from "@/shared/ui/Switch.svelte";
  import type { ApiClient } from "@/shared/api/client";
  import { messageFromError } from "@/shared/api/client";
  import { queryKeys } from "@/shared/api/query-keys";
  import { formatDateTime, formatNumber } from "@/shared/format/financial";
  import { aiClassificationQuery } from "@/data/classification/queries";
  import type { AiClassificationStatus } from "@/data/classification/types";
  import AiClassificationConfirmDialog from "./AiClassificationConfirmDialog.svelte";

  let { api, demoMode = false }: { api: ApiClient; demoMode?: boolean } =
    $props();

  const status = createQuery(() => aiClassificationQuery(() => api));
  const qc = useQueryClient();
  let confirming = $state<"enable" | "backfill" | "clear" | null>(null);
  let error = $state("");

  const data = $derived(status.data);
  const enabled = $derived(data?.enabled ?? false);
  const hasResults = $derived(
    (data?.classifiedCount ?? 0) + (data?.undeterminedCount ?? 0) > 0,
  );

  function applyStatus(next: AiClassificationStatus) {
    qc.setQueryData(queryKeys.aiClassification, next);
    error = "";
  }

  // New AI categories show up in activity once a scan settles.
  let wasScanning = false;
  $effect(() => {
    const scanning = data?.scanning ?? false;
    if (wasScanning && !scanning)
      qc.invalidateQueries({ queryKey: queryKeys.bank });
    wasScanning = scanning;
  });

  const setEnabled = createMutation(() => ({
    mutationFn: (next: boolean) =>
      api.put<AiClassificationStatus>("/api/classification/ai", {
        enabled: next,
      }),
    onSuccess: applyStatus,
    onError: (cause) => (error = messageFromError(cause)),
  }));
  const backfill = createMutation(() => ({
    mutationFn: () =>
      api.post<AiClassificationStatus>("/api/classification/ai/backfill", {}),
    onSuccess: applyStatus,
    onError: (cause) => (error = messageFromError(cause)),
  }));
  const clear = createMutation(() => ({
    mutationFn: () =>
      api.delete<AiClassificationStatus>("/api/classification/ai/results"),
    onSuccess: (next) => {
      applyStatus(next);
      qc.invalidateQueries({ queryKey: queryKeys.bank });
    },
    onError: (cause) => (error = messageFromError(cause)),
  }));
  const busy = $derived(
    setEnabled.isPending || backfill.isPending || clear.isPending,
  );

  // Turning it on explains what is sent and what it costs first; turning it
  // off keeps the results already applied, so it needs no confirmation.
  function requestEnabled(next: boolean) {
    if (next) confirming = "enable";
    else setEnabled.mutate(false);
  }

  function confirm() {
    const action = confirming;
    confirming = null;
    if (action === "enable") setEnabled.mutate(true);
    if (action === "backfill") backfill.mutate();
    if (action === "clear") clear.mutate();
  }

  // One set of numbers: every stored AI result, whichever scan produced it.
  const totals = $derived(
    data
      ? `目前由 AI 分類 ${formatNumber(data.classifiedCount)} 筆、無法判斷 ${formatNumber(data.undeterminedCount)} 筆`
      : "",
  );
  const backfillSummary = $derived.by(() => {
    const backfillState = data?.backfill;
    if (!backfillState || backfillState.status === "idle")
      return hasResults
        ? totals
        : "啟用前已同步的活動不會自動處理，按下按鈕後才交由 AI 分類。";
    return backfillState.status === "running"
      ? `處理中，${totals}`
      : `${formatDateTime(backfillState.completedAt ?? undefined)} 完成，${totals}`;
  });
</script>

<Card class="w-full min-w-0">
  <CardHeader class="gap-4">
    <div class="flex items-start justify-between gap-4">
      <div class="min-w-0">
        <h2 class="text-lg font-semibold">AI 自動分類</h2>
        <p class="text-sm text-muted-foreground">
          系統規則與未分類的活動，同步後由 AI
          依各分類的定義自動分類；判斷不出來的維持原分類。
        </p>
      </div>
      <Switch
        aria-label={enabled ? "停用 AI 自動分類" : "啟用 AI 自動分類"}
        disabled={demoMode || busy || !data}
        bind:checked={() => enabled, requestEnabled}
      />
    </div>
  </CardHeader>
  <CardContent class="grid gap-4">
    {#if status.isPending}
      <p class="text-sm text-muted-foreground">載入中…</p>
    {:else if status.isError}
      <p class="text-sm text-coral">AI 自動分類狀態載入失敗。</p>
    {:else if data}
      {#if enabled}
        <div class="rounded-lg border border-border bg-muted/30 p-4">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="min-w-0">
              <h3 class="text-sm font-semibold">過往紀錄</h3>
              <p class="mt-1 text-sm text-muted-foreground">
                {backfillSummary}
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={demoMode || busy || data.backfill.status === "running"}
              onclick={() => (confirming = "backfill")}
              >{data.backfill.status === "running"
                ? "處理中…"
                : "自動分類過往紀錄"}</Button
            >
          </div>
          {#if data.pausedUntil}
            <p class="mt-3 text-sm text-amber-800">
              今日 AI 額度已用完，{formatDateTime(data.pausedUntil)} 後自動繼續。
            </p>
          {/if}
        </div>
      {/if}
      {#if !enabled && hasResults}
        <p class="text-sm text-muted-foreground">
          已停用：不再分類新的活動，已分類的結果仍會保留。{totals}。
        </p>
      {/if}
      {#if hasResults}
        <div class="flex justify-end">
          <Button
            variant="ghost"
            size="sm"
            disabled={demoMode || busy}
            onclick={() => (confirming = "clear")}>清除 AI 分類結果</Button
          >
        </div>
      {/if}
    {/if}
    {#if error}<p class="text-sm text-coral">{error}</p>{/if}
  </CardContent>
</Card>

{#if confirming}
  <AiClassificationConfirmDialog
    action={confirming}
    classifiedCount={data?.classifiedCount ?? 0}
    onCancel={() => (confirming = null)}
    onConfirm={confirm}
  />
{/if}
