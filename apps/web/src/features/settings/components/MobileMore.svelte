<script lang="ts">
  import {
    Bot,
    Clock3,
    Database,
    Info,
    Settings,
    Smartphone,
    WalletCards,
  } from "@lucide/svelte";
  import Card from "@/shared/ui/Card.svelte";
  import CardContent from "@/shared/ui/CardContent.svelte";
  import {
    canOfferInstallGuide,
    installState,
    triggerInstallAction,
  } from "@/shared/pwa/install-state.svelte";
  import type { ApiClient } from "@/shared/api/client";
  import type { View } from "@/app/types";
  import type { ClassificationRuleRow } from "@/data/classification/types";
  import type { Release } from "@/data/releases/queries";
  import { connectorList } from "@taiwan-fin-hub/shared";
  import {
    getActionableSyncJobs,
    getUnavailableSyncJobs,
    getConfiguredSyncJobs,
    getHealthySyncJobs,
    getPendingSyncJobs,
  } from "@/data/connectors/sync-status";
  import type { ConnectorId, SyncJobRow } from "@/data/connectors/types";
  import AiClassificationCard from "./AiClassificationCard.svelte";
  import ReleaseHistoryDialog from "./ReleaseHistoryDialog.svelte";

  let {
    history,
    api,
    demoMode,
    jobs,
    jobsLoading = false,
    jobsError = false,
    rules,
    navigate,
    openConnector,
  }: {
    history: Release[];
    api: ApiClient;
    demoMode: boolean;
    jobs: SyncJobRow[];
    jobsLoading?: boolean;
    jobsError?: boolean;
    rules: ClassificationRuleRow[];
    navigate: (view: View) => void;
    openConnector: (id: ConnectorId) => void;
  } = $props();
  const sources = connectorList;
  const configuredSources = $derived(getConfiguredSyncJobs(jobs));
  const customRuleCount = $derived(
    rules.filter((rule) => !rule.isSystem).length,
  );
  const unhealthy = $derived(getActionableSyncJobs(jobs));
  const unavailable = $derived(getUnavailableSyncJobs(jobs));
  const healthy = $derived(getHealthySyncJobs(jobs));
  const pending = $derived(getPendingSyncJobs(jobs));
  const actionableSources = $derived(
    sources.filter((source) =>
      unhealthy.some((job) => job.connectorId === source.id),
    ),
  );
</script>

<div class="grid gap-4">
  {#if demoMode}<span
      class="w-fit rounded-full bg-steel/10 px-3 py-1 text-sm font-semibold text-steel"
      >Demo 資料</span
    >{/if}
  <Card
    ><CardContent class="pt-5"
      ><p class="text-sm font-semibold text-subtle">資料健康度</p>
      <p class="mt-2 text-2xl font-bold">
        {#if jobsLoading}
          同步狀態載入中…
        {:else if jobsError}
          無法載入同步狀態
        {:else if configuredSources.length === 0}
          尚未設定資料來源
        {:else}
          {healthy.length} / {configuredSources.length} 已設定來源正常
        {/if}
      </p>
      {#if jobsError}
        <p class="mt-2 text-sm font-semibold text-coral">請稍後再試。</p>
      {:else if unhealthy.length}
        <p class="mt-2 text-sm font-semibold text-coral">
          {unhealthy.length} 個來源需要處理
        </p>
      {:else if unavailable.length}
        <p class="mt-2 text-sm font-semibold text-amber-700">
          {unavailable.length} 個來源暫時無法更新，目前沿用上次資料
        </p>
      {:else if pending.length}
        <p class="mt-2 text-sm font-semibold text-amber-700">
          {pending.length} 個來源等待首次同步
        </p>
      {/if}</CardContent
    ></Card
  >
  {#if actionableSources.length}
    <section>
      <div class="mb-2 flex items-center justify-between">
        <h2 class="text-base font-semibold text-coral">需要處理</h2>
        <button
          class="min-h-8 px-2 text-sm font-semibold text-steel"
          onclick={() => navigate("data-sources")}>全部來源</button
        >
      </div>
      <Card
        ><div class="divide-y divide-ink/8">
          {#each actionableSources as source (source.id)}
            <button
              type="button"
              class="flex min-h-12 w-full items-center justify-between gap-3 px-4 py-3 text-left text-sm transition hover:bg-paper focus-visible:outline-2 focus-visible:outline-steel"
              aria-label={`管理${source.title}`}
              onclick={() => openConnector(source.id)}
            >
              <span class="font-semibold">{source.title}</span><span
                class="text-coral">需要處理 ›</span
              >
            </button>{/each}
        </div></Card
      >
    </section>
  {/if}
  <AiClassificationCard
    {api}
    {demoMode}
    onManage={() => navigate("classification-rules")}
  />
  <section>
    <h2 class="mb-2 text-base font-semibold text-subtle">設定與資料</h2>
    <Card
      ><div class="divide-y divide-ink/8">
        <button
          class="flex min-h-16 w-full items-center gap-3 px-4 py-3 text-left"
          onclick={() => navigate("data-sources")}
          ><span
            class="flex size-10 items-center justify-center rounded-xl bg-steel/10 text-steel"
            ><Database class="size-5" /></span
          ><span class="flex-1"
            ><span class="block font-semibold">資料來源與連接器</span><span
              class="block text-sm text-subtle">狀態、憑證、排程與重新驗證</span
            ></span
          ><span class="text-sm font-semibold text-steel"
            >{configuredSources.length} 個　›</span
          ></button
        >
        <button
          class="flex min-h-16 w-full items-center gap-3 px-4 py-3 text-left"
          onclick={() => navigate("sync-notifications")}
          ><span
            class="flex size-10 items-center justify-center rounded-xl bg-steel/10 text-steel"
            ><Clock3 class="size-5" /></span
          ><span class="flex-1"
            ><span class="block font-semibold">同步與通知</span><span
              class="block text-sm text-subtle">預設排程、推播與同步結果</span
            ></span
          ><span class="text-sm font-semibold text-steel">›</span></button
        >
        <button
          class="flex min-h-16 w-full items-center gap-3 px-4 py-3 text-left"
          onclick={() => navigate("exchange-rates")}
          ><span
            class="flex size-10 items-center justify-center rounded-xl bg-steel/10 text-steel"
            ><WalletCards class="size-5" /></span
          ><span class="flex-1"
            ><span class="block font-semibold">匯率</span><span
              class="block text-sm text-subtle">查看外幣換算</span
            ></span
          ><span class="text-sm font-semibold text-steel">›</span></button
        >
        <button
          class="flex min-h-16 w-full items-center gap-3 px-4 py-3 text-left"
          onclick={() => navigate("classification-rules")}
          ><span
            class="flex size-10 items-center justify-center rounded-xl bg-steel/10 text-steel"
            ><Settings class="size-5" /></span
          ><span class="flex-1"
            ><span class="block font-semibold">分類</span><span
              class="block text-sm text-subtle">自訂規則、AI 與自動配對</span
            ></span
          ><span class="text-sm font-semibold text-steel"
            >{customRuleCount} 條自訂　›</span
          ></button
        >
        <button
          type="button"
          class="flex min-h-16 w-full items-center gap-3 px-4 py-3 text-left"
          onclick={() => navigate("ai-assistant")}
          ><span
            class="flex size-10 items-center justify-center rounded-xl bg-steel/10 text-steel"
            ><Bot class="size-5" /></span
          ><span class="flex-1"
            ><span class="block font-semibold">AI 助理（MCP）</span><span
              class="block text-sm text-subtle"
              >連接 Codex、ChatGPT 等 AI 助理</span
            ></span
          ><span class="text-sm font-semibold text-steel">›</span></button
        >
        {#if canOfferInstallGuide()}
          <button
            type="button"
            class="flex min-h-16 w-full items-center gap-3 px-4 py-3 text-left"
            onclick={() => void triggerInstallAction()}
            ><span
              class="flex size-10 items-center justify-center rounded-xl bg-steel/10 text-steel"
              ><Smartphone class="size-5" /></span
            ><span class="flex-1"
              ><span class="block font-semibold">加入主畫面</span><span
                class="block text-sm text-subtle"
                >全螢幕操作、離線秒開與推播通知</span
              ></span
            ><span class="text-sm font-semibold text-steel"
              >{installState.canPrompt ? "安裝" : "步驟"}　›</span
            ></button
          >
        {/if}
        <button
          type="button"
          class="flex min-h-16 w-full items-center gap-3 px-4 py-3 text-left"
          onclick={() => navigate("about")}
          ><span
            class="flex size-10 items-center justify-center rounded-xl bg-steel/10 text-steel"
            ><Info class="size-5" /></span
          ><span class="flex-1"
            ><span class="block font-semibold">關於</span><span
              class="block text-sm text-subtle">外觀主題、版本與診斷資訊</span
            ></span
          ><span class="text-sm font-semibold text-steel">›</span></button
        >
        <ReleaseHistoryDialog
          {history}
          class="min-h-16 w-full rounded-none px-4 py-3 focus-visible:-outline-offset-2"
        />
      </div></Card
    >
  </section>
</div>
