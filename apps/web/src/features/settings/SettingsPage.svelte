<script lang="ts">
  import { tick } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { createQuery } from "@tanstack/svelte-query";
  import { Plus } from "@lucide/svelte";
  import type { ApiClient } from "@/shared/api/client";
  import type { MobileSettingsView, View } from "@/app/types";
  import { exchangeRatesQuery } from "@/data/assets/queries";
  import { classificationRulesQuery } from "@/data/classification/queries";
  import { connectorList } from "@taiwan-fin-hub/shared";
  import { syncJobsQuery } from "@/data/connectors/queries";
  import {
    getActionableSyncJobs,
    getConfiguredSyncJobs,
    getHealthySyncJobs,
    getPendingSyncJobs,
    getSyncSourceStatus,
  } from "@/data/connectors/sync-status";
  import { notificationConfigQuery } from "@/data/notifications/queries";
  import type { ConnectorId } from "@/data/connectors/types";
  import { formatDateTime } from "@/shared/format/financial";
  import Button from "@/shared/ui/Button.svelte";
  import type { Release } from "@/data/releases/queries";
  import AboutPanel from "./components/AboutPanel.svelte";
  import AppearancePanel from "./components/AppearancePanel.svelte";
  import MobileMore from "./components/MobileMore.svelte";
  import AddSourceDialog from "./components/AddSourceDialog.svelte";
  import SourceRow from "./components/SourceRow.svelte";
  import { formatSyncSchedule } from "./model/schedule";
  import {
    groupSourcesByStatus,
    sourceCapabilitySummary,
  } from "./model/sources";

  type LazyPanelLoaders = {
    connector: () => Promise<
      typeof import("./connectors/ConnectorPanel.svelte")
    >;
    mcp: () => Promise<typeof import("./components/McpPanel.svelte")>;
    schedule: () => Promise<
      typeof import("./components/DefaultSchedulePanel.svelte")
    >;
    notifications: () => Promise<
      typeof import("./components/NotificationPanel.svelte")
    >;
    exchangeRates: () => Promise<
      typeof import("./components/ExchangeRatesPanel.svelte")
    >;
    aiClassification: () => Promise<
      typeof import("./components/AiClassificationPanel.svelte")
    >;
    classificationRules: () => Promise<
      typeof import("./components/ClassificationRulesPanel.svelte")
    >;
  };
  type LazyPanelKey = keyof LazyPanelLoaders;

  const panelLoaders: LazyPanelLoaders = {
    connector: () => import("./connectors/ConnectorPanel.svelte"),
    mcp: () => import("./components/McpPanel.svelte"),
    schedule: () => import("./components/DefaultSchedulePanel.svelte"),
    notifications: () => import("./components/NotificationPanel.svelte"),
    exchangeRates: () => import("./components/ExchangeRatesPanel.svelte"),
    aiClassification: () => import("./components/AiClassificationPanel.svelte"),
    classificationRules: () =>
      import("./components/ClassificationRulesPanel.svelte"),
  };
  const panelPromises = new Map<LazyPanelKey, Promise<unknown>>();
  let panelRetryToken = $state(0);

  function loadPanel<K extends LazyPanelKey>(
    key: K,
  ): ReturnType<LazyPanelLoaders[K]> {
    void panelRetryToken;
    let pending = panelPromises.get(key);
    if (!pending) {
      pending = panelLoaders[key]().catch((error) => {
        panelPromises.delete(key);
        throw error;
      });
      panelPromises.set(key, pending);
    }
    return pending as ReturnType<LazyPanelLoaders[K]>;
  }

  function retryPanel(key: LazyPanelKey) {
    panelPromises.delete(key);
    panelRetryToken += 1;
  }

  const isDesktop = new MediaQuery("(min-width: 768px)");
  let {
    api,
    history,
    demoMode,
    connectorTarget,
    mobileView,
    navigate,
    addSourceOpen = $bindable(false),
    addSourcePreview = false,
  }: {
    api: ApiClient;
    history: Release[];
    demoMode: boolean;
    connectorTarget?: ConnectorId | null;
    mobileView?: MobileSettingsView | "more";
    navigate: (
      view: View,
      targetConnector?: ConnectorId,
      options?: { fromAddSource?: boolean },
    ) => void;
    /** 「新增資料來源」面板是否開啟；由 App 管理，從面板選入的連接器返回時可重新打開。 */
    addSourceOpen?: boolean;
    /** 只顯示新增面板的靜態畫面，供手機跟手返回時當作底層頁面。 */
    addSourcePreview?: boolean;
  } = $props();
  const sources = connectorList;
  const settingTabs = [
    { view: "settings" as const, label: "總覽" },
    { view: "data-sources" as const, label: "資料來源" },
    { view: "sync-notifications" as const, label: "同步與通知" },
    { view: "exchange-rates" as const, label: "匯率" },
    { view: "classification-rules" as const, label: "分類" },
    { view: "ai-assistant" as const, label: "AI 助理" },
    { view: "about" as const, label: "關於" },
  ];
  const jobs = createQuery(() => syncJobsQuery(() => api));
  const rules = createQuery(() => classificationRulesQuery(() => api));
  const rates = createQuery(() => exchangeRatesQuery(() => api));
  const notifications = createQuery(() => notificationConfigQuery(() => api));
  // 選取的來源由 App 管理，手機版頂部返回鍵才能從詳情回到清單。
  const activeConnector = $derived(connectorTarget ?? null);
  const syncJobsState = $derived(
    jobs.isPending ? "loading" : jobs.isError ? "error" : "ready",
  );
  const syncJobRows = $derived(jobs.data ?? []);
  const sourceGroups = $derived(groupSourcesByStatus(sources, syncJobRows));
  const linkedSources = $derived(
    sources.filter((source) => !sourceGroups.available.includes(source)),
  );
  const needsActionJobs = $derived(getActionableSyncJobs(syncJobRows));
  const pendingSyncJobs = $derived(getPendingSyncJobs(syncJobRows));
  const configuredSources = $derived(getConfiguredSyncJobs(syncJobRows));
  const healthySources = $derived(getHealthySyncJobs(syncJobRows));
  const needsAction = $derived(needsActionJobs.length);
  const pendingSources = $derived(pendingSyncJobs.length);
  const actionJob = $derived(needsActionJobs.at(0));
  const actionSource = $derived(
    sources.find((source) => source.id === actionJob?.connectorId),
  );
  const latestSuccessAt = $derived(
    (jobs.data ?? []).reduce<string | undefined>((latest, job) => {
      if (!job.lastSuccessAt) return latest;
      return !latest || job.lastSuccessAt > latest ? job.lastSuccessAt : latest;
    }, undefined),
  );
  const inheritedJob = $derived(
    configuredSources.find(
      (job) => job.enabled && job.scheduleMode === "inherit",
    ),
  );
  const inheritedJobCount = $derived(
    configuredSources.filter(
      (job) => job.enabled && job.scheduleMode === "inherit",
    ).length,
  );
  const scheduleSummary = $derived(
    !inheritedJob ? "尚未設定" : formatSyncSchedule(inheritedJob),
  );
  const ratesSummary = $derived(
    (rates.data ?? [])
      .map((rate) => `${rate.currency} ${rate.rateTwd.toFixed(2)}`)
      .join(" · ") || "尚未設定",
  );
  const notificationSummary = $derived(
    notifications.isPending
      ? "載入中…"
      : notifications.data?.enabled
        ? "已開啟"
        : "未啟用",
  );
  const notificationDescription = $derived(
    notifications.data?.enabled ? "失敗與重新驗證時通知" : "前往同步與通知開啟",
  );
  const customRuleCount = $derived(
    (rules.data ?? []).filter((rule) => !rule.isSystem).length,
  );
  const rulesSummary = $derived(
    rules.isPending
      ? "載入中…"
      : `${customRuleCount} 條自訂規則 · 含自動分類與配對`,
  );
  const enabledRuleCount = $derived(
    (rules.data ?? []).filter((rule) => !rule.isSystem && rule.enabled).length,
  );
  const recentJobs = $derived(getConfiguredSyncJobs(syncJobRows));
  const recentSuccessCount = $derived(
    recentJobs.filter((job) => job.lastStatus === "success").length,
  );
  const nextRunAt = $derived(
    recentJobs.reduce<string | undefined>((next, job) => {
      if (!job.nextRunAt) return next;
      return !next || job.nextRunAt < next ? job.nextRunAt : next;
    }, undefined),
  );
  function selectConnector(id: ConnectorId) {
    navigate("data-sources", activeConnector === id ? undefined : id);
  }

  function openConnector(id: ConnectorId) {
    navigate("data-sources", id);
  }

  function pickNewSource(id: ConnectorId) {
    addSourceOpen = false;
    navigate("data-sources", id, { fromAddSource: true });
  }

  let desktopDetailHeading = $state<HTMLElement>();
  async function focusConnectorDetail() {
    await tick();
    // 桌面聚焦詳情面板標題；手機版的連接器名稱在 App 頁首，改聚焦頁首標題。
    [
      desktopDetailHeading,
      document.querySelector<HTMLElement>("header [data-page-title]"),
    ]
      .find((heading) => heading?.offsetParent)
      ?.focus();
  }

  function isActiveTab(tabView: (typeof settingTabs)[number]["view"]) {
    return tabView === "settings"
      ? !mobileView || mobileView === "more"
      : mobileView === tabView;
  }
</script>

{#snippet panelLoading()}
  <div
    class="rounded-xl border border-border bg-card p-6 text-center text-sm text-muted-foreground"
  >
    載入設定面板中…
  </div>
{/snippet}

{#snippet panelError(key: LazyPanelKey)}
  <div
    class="flex flex-col items-center justify-center gap-3 rounded-xl border border-border bg-card p-6 text-center"
    role="alert"
  >
    <p class="text-sm text-muted-foreground">無法載入設定面板。</p>
    <Button size="sm" variant="outline" onclick={() => retryPanel(key)}
      >重新載入</Button
    >
  </div>
{/snippet}

<div class={addSourcePreview ? "hidden" : "grid min-w-0 gap-5"}>
  <nav
    aria-label="設定分類"
    class="no-scrollbar hidden overflow-x-auto border-b border-border bg-card md:flex md:gap-1 md:px-1"
  >
    {#each settingTabs as tab (tab.view)}
      <button
        class={`min-h-11 shrink-0 rounded-t-lg px-4 text-sm font-semibold transition ${isActiveTab(tab.view) ? "bg-muted text-steel" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"}`}
        aria-current={isActiveTab(tab.view) ? "page" : undefined}
        onclick={() => navigate(tab.view)}>{tab.label}</button
      >
    {/each}
  </nav>

  {#if mobileView === "more"}
    <MobileMore
      {history}
      {demoMode}
      jobs={jobs.data ?? []}
      jobsLoading={jobs.isPending}
      jobsError={jobs.isError}
      rules={rules.data ?? []}
      {navigate}
      {api}
      {openConnector}
    />
  {:else if mobileView === "ai-assistant"}
    <div class="grid min-w-0 gap-4">
      <section aria-label="AI 助理頁標題" class="hidden min-w-0 md:block">
        <h2 class="text-2xl font-bold tracking-tight">AI 助理（MCP）</h2>
        <p class="mt-1 text-sm text-muted-foreground">
          用 MCP 讓 AI 助理回答「這個月餐飲花多少」，也能代你分類交易與同步。
        </p>
      </section>
      {#await loadPanel("mcp")}
        {@render panelLoading()}
      {:then module}
        {@const McpPanel = module.default}
        <McpPanel {demoMode} />
      {:catch}
        {@render panelError("mcp")}
      {/await}
    </div>
  {:else if mobileView === "about"}
    <div class="grid min-w-0 gap-4">
      <h2 class="hidden text-2xl font-bold tracking-tight md:block">關於</h2>
      <AboutPanel />
      <AppearancePanel />
    </div>
  {:else if mobileView === "data-sources"}
    <div class="grid min-w-0 gap-4">
      <section
        aria-label="資料來源頁標題"
        class={`min-w-0 flex-wrap items-center justify-between gap-3 pt-3 md:items-end md:pt-0 ${activeConnector ? "hidden md:flex" : "flex"}`}
      >
        <div>
          <h2 class="hidden text-2xl font-bold tracking-tight md:block">
            資料來源與連接器
          </h2>
          <p class="text-sm text-muted-foreground md:mt-1">
            {#if syncJobsState === "loading"}
              正在讀取資料來源狀態…
            {:else if syncJobsState === "error"}
              無法取得資料來源狀態，請稍後再試。
            {:else}
              {linkedSources.length} 個已連接 · {sourceGroups.actionable.length}
              個需要處理
            {/if}
          </p>
        </div>
        <Button
          size="sm"
          disabled={syncJobsState !== "ready"}
          onclick={() => (addSourceOpen = true)}
          ><Plus class="size-4" />新增資料來源</Button
        >
      </section>

      <div
        class="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,560px)_minmax(0,1fr)]"
      >
        <section
          aria-label="資料來源清單"
          class={`min-w-0 content-start ${activeConnector ? "hidden md:grid" : "grid"}`}
        >
          {#if syncJobsState === "ready" && linkedSources.length === 0}
            <div
              class="rounded-xl border border-dashed border-border bg-card p-6 text-center"
            >
              <p class="font-semibold">尚未連接任何資料來源</p>
              <p class="mt-1 text-sm text-muted-foreground">
                選擇銀行、電子發票或集保，輸入登入資訊後即可開始同步。
              </p>
              <Button
                class="mt-4"
                size="sm"
                onclick={() => (addSourceOpen = true)}
                ><Plus class="size-4" />新增資料來源</Button
              >
            </div>
          {:else if syncJobsState === "ready"}
            <div
              class="overflow-hidden rounded-xl border border-border bg-card shadow-xs"
            >
              {#if sourceGroups.actionable.length}
                <h3
                  class="flex justify-between px-4 pb-2 pt-3 text-sm font-semibold text-coral"
                >
                  <span>需要處理</span><span
                    >{sourceGroups.actionable.length}</span
                  >
                </h3>
                {#each sourceGroups.actionable as source (source.id)}
                  <SourceRow
                    id={source.id}
                    title={source.title}
                    job={sourceGroups.jobById.get(source.id)}
                    selected={activeConnector === source.id}
                    onSelect={() => selectConnector(source.id)}
                  />
                {/each}
              {/if}
              {#if sourceGroups.connected.length}
                <h3
                  class={`flex justify-between px-4 pb-2 pt-3 text-sm font-semibold text-muted-foreground ${sourceGroups.actionable.length ? "border-t border-border" : ""}`}
                >
                  <span>已連接</span><span>{sourceGroups.connected.length}</span
                  >
                </h3>
                {#each sourceGroups.connected as source (source.id)}
                  <SourceRow
                    id={source.id}
                    title={source.title}
                    job={sourceGroups.jobById.get(source.id)}
                    selected={activeConnector === source.id}
                    onSelect={() => selectConnector(source.id)}
                  />
                {/each}
              {/if}
            </div>
          {/if}
        </section>

        {#if isDesktop.current}
          <section
            aria-label="連接器詳情"
            class="min-h-[520px] min-w-0 rounded-xl border border-border bg-card p-5 shadow-xs"
          >
            {#if activeConnector}
              {@const selectedSource = sources.find(
                (source) => source.id === activeConnector,
              )}
              <div class="mb-4 flex items-start justify-between gap-3">
                <div>
                  <h2
                    bind:this={desktopDetailHeading}
                    class="text-lg font-bold outline-none"
                    tabindex="-1"
                  >
                    {selectedSource?.title}
                  </h2>
                  <p class="mt-1 text-sm text-muted-foreground">
                    {selectedSource && sourceCapabilitySummary(selectedSource)}
                  </p>
                </div>
                <button
                  class="text-sm font-semibold text-muted-foreground hover:text-foreground"
                  onclick={() => navigate("data-sources")}>關閉</button
                >
              </div>
              {#await loadPanel("connector")}
                {@render panelLoading()}
              {:then module}
                {@const ConnectorPanel = module.default}
                {#key activeConnector}<ConnectorPanel
                    {api}
                    connectorId={activeConnector}
                    {demoMode}
                    title={selectedSource?.title ?? "連接器"}
                    embedded
                    onUnlinked={() => navigate("data-sources")}
                  />{/key}
              {:catch}
                {@render panelError("connector")}
              {/await}
            {:else}
              <div class="grid min-h-[480px] place-items-center text-center">
                <div>
                  <p class="text-base font-semibold">選擇一個資料來源</p>
                  <p class="mt-1 text-sm text-muted-foreground">
                    查看連線狀態、同步範圍與驗證設定。
                  </p>
                </div>
              </div>
            {/if}
          </section>
        {:else if activeConnector}
          {@const mobileSource = sources.find(
            (source) => source.id === activeConnector,
          )}
          <section
            aria-label="連接器設定"
            class="grid min-w-0 gap-4 pt-3"
            data-connector-settings={activeConnector}
          >
            <!-- 連接器名稱在 App 頁首；能力摘要比照清單頁，放在頁首下方當副標。 -->
            <p class="text-sm text-muted-foreground">
              {mobileSource && sourceCapabilitySummary(mobileSource)}
            </p>
            <div
              class="min-w-0 rounded-xl border border-border bg-card p-4 shadow-xs"
            >
              {#await loadPanel("connector")}
                {@render panelLoading()}
              {:then module}
                {@const ConnectorPanel = module.default}
                {#key activeConnector}<ConnectorPanel
                    {api}
                    connectorId={activeConnector}
                    {demoMode}
                    title={mobileSource?.title ?? "連接器"}
                    embedded
                    onUnlinked={() => navigate("data-sources")}
                  />{/key}
              {:catch}
                {@render panelError("connector")}
              {/await}
            </div>
          </section>
        {/if}
      </div>
    </div>
  {:else if mobileView === "sync-notifications"}
    <div class="grid min-w-0 gap-4">
      <section aria-label="同步通知頁標題" class="hidden min-w-0 md:block">
        <h2 class="text-2xl font-bold tracking-tight">同步與通知</h2>
        <p class="mt-1 text-sm text-muted-foreground">
          設定所有連接器共用的預設排程與通知時機。
        </p>
      </section>

      {#if isDesktop.current}
        <div class="grid gap-4 lg:grid-cols-[minmax(0,560px)_minmax(0,1fr)]">
          {#await loadPanel("schedule")}
            {@render panelLoading()}
          {:then module}
            {@const DefaultSchedulePanel = module.default}
            <DefaultSchedulePanel
              {api}
              {demoMode}
              jobs={jobs.data ?? []}
              variant="desktop"
            />
          {:catch}
            {@render panelError("schedule")}
          {/await}
          {#await loadPanel("notifications")}
            {@render panelLoading()}
          {:then module}
            {@const NotificationPanel = module.default}
            <NotificationPanel {api} {demoMode} variant="desktop" />
          {:catch}
            {@render panelError("notifications")}
          {/await}
        </div>

        <section
          aria-label="最近排程"
          class="min-w-0 rounded-xl border border-border bg-card p-[18px] shadow-xs"
        >
          <div class="flex items-center justify-between gap-3">
            <h2 class="text-base font-bold">最近一次排程</h2>
            <span class="text-sm text-muted-foreground">
              {latestSuccessAt ? formatDateTime(latestSuccessAt) : "尚無紀錄"}
            </span>
          </div>
          <div class="mt-3 grid gap-3 sm:grid-cols-3">
            <div class="rounded-lg bg-muted px-3 py-2.5">
              <p class="text-sm font-bold text-moss">
                {recentSuccessCount} 個成功
              </p>
            </div>
            <div class="rounded-lg bg-coral/5 px-3 py-2.5">
              <p class="text-sm font-bold text-coral">
                {needsAction} 個需要處理
              </p>
            </div>
            <div class="rounded-lg bg-muted px-3 py-2.5">
              <p class="text-sm font-semibold">
                下次：{nextRunAt ? formatDateTime(nextRunAt) : "尚未排程"}
              </p>
            </div>
          </div>
        </section>
      {:else}
        <div class="grid min-w-0 gap-4">
          {#await loadPanel("schedule")}
            {@render panelLoading()}
          {:then module}
            {@const DefaultSchedulePanel = module.default}
            <DefaultSchedulePanel {api} {demoMode} jobs={jobs.data ?? []} />
          {:catch}
            {@render panelError("schedule")}
          {/await}
          {#await loadPanel("notifications")}
            {@render panelLoading()}
          {:then module}
            {@const NotificationPanel = module.default}
            <NotificationPanel {api} {demoMode} />
          {:catch}
            {@render panelError("notifications")}
          {/await}
        </div>
      {/if}
    </div>
  {:else if mobileView === "exchange-rates"}
    <div class="grid min-w-0 gap-4">
      <div class="hidden items-center justify-between gap-4 md:flex">
        <div>
          <h2 class="text-2xl font-bold tracking-tight">匯率</h2>
          <p class="mt-1 text-sm text-muted-foreground">
            查看資產與活動使用的換算基準，必要時手動更新。
          </p>
        </div>
      </div>

      <section
        aria-label="匯率摘要"
        class="hidden min-w-0 gap-3 md:grid md:grid-cols-3"
      >
        <div class="rounded-xl border border-border bg-card p-4 shadow-xs">
          <p class="text-sm font-semibold text-muted-foreground">基準幣別</p>
          <p class="mt-2 text-lg font-bold">TWD</p>
          <p class="mt-1 text-sm text-muted-foreground">新台幣</p>
        </div>
        <div class="rounded-xl border border-border bg-card p-4 shadow-xs">
          <p class="text-sm font-semibold text-muted-foreground">資料來源</p>
          <p class="mt-2 text-lg font-bold">ExchangeRate-API</p>
          <p class="mt-1 text-sm text-muted-foreground">手動點擊更新</p>
        </div>
        <div class="rounded-xl bg-muted p-4">
          <p class="text-sm font-semibold text-muted-foreground">支援幣別</p>
          <p class="mt-2 text-lg font-bold">{rates.data?.length ?? 0} 筆</p>
          <p class="mt-1 text-sm font-semibold text-steel">
            {(rates.data ?? []).map((rate) => rate.currency).join(" · ") ||
              "尚未取得"}
          </p>
        </div>
      </section>

      {#if isDesktop.current}
        <div>
          {#await loadPanel("exchangeRates")}
            {@render panelLoading()}
          {:then module}
            {@const ExchangeRatesPanel = module.default}
            <ExchangeRatesPanel {api} {demoMode} variant="desktop" />
          {:catch}
            {@render panelError("exchangeRates")}
          {/await}
        </div>
        <aside class="rounded-lg bg-muted p-3 text-sm text-muted-foreground">
          匯率僅用於資產總覽與統計換算，不會變更原始交易幣別或金額。
        </aside>
      {:else}
        <div>
          {#await loadPanel("exchangeRates")}
            {@render panelLoading()}
          {:then module}
            {@const ExchangeRatesPanel = module.default}
            <ExchangeRatesPanel {api} {demoMode} />
          {:catch}
            {@render panelError("exchangeRates")}
          {/await}
        </div>
      {/if}
    </div>
  {:else if mobileView === "classification-rules"}
    <div class="grid min-w-0 gap-4">
      <div class="hidden items-center justify-between gap-4 md:flex">
        <div>
          <h2 class="text-2xl font-bold tracking-tight">分類</h2>
          <p class="mt-1 text-sm text-muted-foreground">
            管理自訂規則與 AI
            自動分類，也會自動處理帳戶互轉、信用卡年費減免與發票配對。
          </p>
        </div>
      </div>

      <section
        aria-label="分類規則摘要"
        class="hidden min-w-0 gap-3 md:grid md:grid-cols-2"
      >
        <div class="rounded-xl border border-border bg-card p-3.5 shadow-xs">
          <p class="text-sm font-semibold text-muted-foreground">自訂規則</p>
          <p class="mt-1 text-lg font-bold">{customRuleCount}</p>
        </div>
        <div class="rounded-xl border border-border bg-card p-3.5 shadow-xs">
          <p class="text-sm font-semibold text-muted-foreground">已啟用自訂</p>
          <p class="mt-1 text-lg font-bold text-moss">{enabledRuleCount}</p>
        </div>
      </section>

      {#if isDesktop.current}
        <div class="grid gap-4 lg:grid-cols-[minmax(0,690px)_minmax(0,1fr)]">
          <div class="grid min-w-0 content-start gap-4">
            {#await loadPanel("aiClassification")}
              {@render panelLoading()}
            {:then module}
              {@const AiClassificationPanel = module.default}
              <AiClassificationPanel {api} {demoMode} />
            {:catch}
              {@render panelError("aiClassification")}
            {/await}
            {#await loadPanel("classificationRules")}
              {@render panelLoading()}
            {:then module}
              {@const ClassificationRulesPanel = module.default}
              <ClassificationRulesPanel {api} />
            {:catch}
              {@render panelError("classificationRules")}
            {/await}
          </div>
          <aside
            class="min-w-0 rounded-xl border border-border bg-card p-5 shadow-xs"
            aria-label="規則如何運作"
          >
            <h2 class="text-base font-bold">規則如何運作</h2>
            <p class="mt-2 text-sm leading-relaxed text-muted-foreground">
              同步完成後，系統由上到下檢查規則。第一個符合條件的規則會套用到交易。
            </p>
            <div class="mt-5 rounded-lg bg-muted p-3">
              <p class="text-sm font-bold">優先順序很重要</p>
              <p class="mt-1 text-sm leading-relaxed text-muted-foreground">
                將條件較精確的規則放在前面；可在下方調整規則順序。
              </p>
            </div>
            <p class="mt-5 text-sm leading-relaxed text-muted-foreground">
              儲存規則後，交易資料重新載入時會依目前順序重新判定；已手動分類的交易仍以手動覆寫為準。
            </p>
            <p class="mt-3 text-sm leading-relaxed text-muted-foreground">
              規則都不符合時，若已啟用 AI 自動分類，會交由 AI
              判斷；手動分類與規則仍優先。
            </p>
          </aside>
        </div>
      {:else}
        <div class="grid w-full min-w-0 gap-4">
          {#await loadPanel("aiClassification")}
            {@render panelLoading()}
          {:then module}
            {@const AiClassificationPanel = module.default}
            <AiClassificationPanel {api} {demoMode} />
          {:catch}
            {@render panelError("aiClassification")}
          {/await}
          {#await loadPanel("classificationRules")}
            {@render panelLoading()}
          {:then module}
            {@const ClassificationRulesPanel = module.default}
            <ClassificationRulesPanel {api} />
          {:catch}
            {@render panelError("classificationRules")}
          {/await}
        </div>
      {/if}
    </div>
  {:else}
    <div class="grid min-w-0 gap-4">
      <section
        aria-label="設定總覽介紹"
        class="flex min-w-0 flex-wrap items-center justify-between gap-3"
      >
        <div>
          <h2 class="text-2xl font-bold tracking-tight">設定總覽</h2>
          <p class="mt-1 text-sm text-muted-foreground">
            先處理資料異常，再調整日常偏好。
          </p>
        </div>
        <p class="text-sm text-muted-foreground">
          狀態更新：{latestSuccessAt
            ? formatDateTime(latestSuccessAt)
            : "尚無同步紀錄"}
        </p>
      </section>

      <section
        aria-label="資料狀態"
        class="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_340px]"
      >
        <div
          class={`min-w-0 rounded-xl border bg-card p-5 shadow-xs ${needsAction ? "border-coral/70 border-l-4" : pendingSources ? "border-amber-200 border-l-4" : "border-border"}`}
        >
          <div class="flex items-center justify-between gap-3">
            <p
              class={`text-sm font-semibold ${needsAction ? "text-coral" : pendingSources ? "text-amber-700" : syncJobsState === "error" ? "text-coral" : "text-muted-foreground"}`}
            >
              {#if syncJobsState === "loading"}
                同步狀態載入中
              {:else if syncJobsState === "error"}
                同步狀態暫時無法取得
              {:else if needsAction}
                需要處理 · {needsAction}
              {:else if pendingSources}
                等待首次同步 · {pendingSources}
              {:else if configuredSources.length === 0}
                尚未設定資料來源
              {:else}
                資料同步狀態
              {/if}
            </p>
            <span
              class={`text-sm font-semibold ${needsAction || syncJobsState === "error" ? "text-coral" : pendingSources ? "text-amber-700" : "text-muted-foreground"}`}
            >
              {#if syncJobsState === "loading"}
                載入中…
              {:else if syncJobsState === "error"}
                無法載入
              {:else if needsAction}
                影響資料更新
              {:else if pendingSources}
                等待同步
              {:else if configuredSources.length === 0}
                尚未設定
              {:else}
                目前正常
              {/if}
            </span>
          </div>
          <h2 class="mt-2 text-xl font-bold">
            {#if syncJobsState === "loading"}
              正在載入同步狀態…
            {:else if syncJobsState === "error"}
              無法載入同步狀態
            {:else if needsAction}
              {actionSource?.title ?? "資料來源需要處理"}
            {:else if pendingSources}
              {pendingSources} 個資料來源等待首次同步
            {:else if configuredSources.length}
              {healthySources.length} / {configuredSources.length} 已設定來源正常
            {:else}
              尚未設定資料來源
            {/if}
          </h2>
          <p class="mt-1 text-sm text-muted-foreground">
            {#if syncJobsState === "loading"}
              請稍候，正在讀取資料來源狀態。
            {:else if syncJobsState === "error"}
              無法確認資料來源狀態，請稍後再試。
            {:else if needsAction}
              查看來源的錯誤說明，重試同步或完成必要的驗證。
            {:else if pendingSources}
              這些來源尚未完成第一次同步，完成後才會列入正常來源。
            {:else if configuredSources.length}
              所有已設定連接器都能正常同步。
            {:else}
              設定資料來源後即可開始同步。
            {/if}
          </p>
          {#if syncJobsState === "ready"}
            <button
              class="mt-4 rounded-lg bg-steel px-3.5 py-2 text-sm font-semibold text-white transition hover:bg-steel/90"
              onclick={() =>
                actionSource
                  ? openConnector(actionSource.id)
                  : navigate("data-sources")}
              >{needsAction ? "查看連接器" : "管理資料來源"}</button
            >
          {/if}
        </div>

        <div
          class="min-w-0 rounded-xl border border-border bg-card p-5 shadow-xs"
          aria-label="資料健康度"
        >
          <div class="flex items-center justify-between gap-3">
            <p class="text-sm font-semibold text-muted-foreground">
              資料健康度
            </p>
            <span
              class={`text-sm font-semibold ${needsAction || syncJobsState === "error" ? "text-coral" : pendingSources ? "text-amber-700" : "text-muted-foreground"}`}
              >{#if syncJobsState === "loading"}載入中…{:else if syncJobsState === "error"}無法載入{:else if needsAction}需要處理{:else if pendingSources}等待首次同步{:else if configuredSources.length === 0}尚未設定{:else}大致正常{/if}</span
            >
          </div>
          <p class="mt-2 text-3xl font-bold">
            {#if syncJobsState !== "ready"}
              —
            {:else if configuredSources.length === 0}
              尚未設定
            {:else}
              {healthySources.length} / {configuredSources.length}
            {/if}
          </p>
          <p class="mt-1 text-sm text-muted-foreground">
            {#if syncJobsState === "loading"}
              正在讀取資料來源狀態。
            {:else if syncJobsState === "error"}
              無法取得資料來源狀態。
            {:else}
              {inheritedJobCount} 個排程啟用 · {latestSuccessAt
                ? `最近成功 ${formatDateTime(latestSuccessAt)}`
                : "尚無成功紀錄"}
            {/if}
          </p>
        </div>
      </section>

      <section
        aria-label="資料來源與自動化"
        class="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_340px]"
      >
        <div
          class="min-w-0 rounded-xl border border-border bg-card p-[18px] shadow-xs"
        >
          <div class="flex items-center justify-between gap-3">
            <h2 class="text-lg font-bold">
              {sourceGroups.actionable.length ? "需要注意" : "資料來源與連接器"}
            </h2>
            <button
              class="text-sm font-semibold text-steel transition hover:text-steel/80"
              onclick={() => navigate("data-sources")}>管理全部 →</button
            >
          </div>
          {#if syncJobsState === "loading"}
            <p class="mt-3 text-sm text-muted-foreground">
              正在讀取資料來源狀態…
            </p>
          {:else if syncJobsState === "error"}
            <p class="mt-3 text-sm text-coral">無法取得資料來源狀態。</p>
          {:else}
            {#if sourceGroups.actionable.length}
              <div class="-mx-[18px] mt-3 border-b border-border">
                {#each sourceGroups.actionable as source (source.id)}
                  <SourceRow
                    id={source.id}
                    title={source.title}
                    job={sourceGroups.jobById.get(source.id)}
                    onSelect={() => openConnector(source.id)}
                  />
                {/each}
              </div>
            {:else}
              <p class="mt-2 text-sm text-muted-foreground">
                {linkedSources.length
                  ? "所有已連接來源都沒有需要處理的問題。"
                  : "尚未連接資料來源，新增後即可開始同步。"}
              </p>
            {/if}
            <div class="mt-4">
              {#if linkedSources.length}
                <p class="text-sm text-muted-foreground">
                  已連接 {linkedSources.length} 個來源
                </p>
              {/if}
              <div class="mt-2 flex flex-wrap gap-2">
                {#each linkedSources as source (source.id)}
                  {@const status = getSyncSourceStatus(
                    sourceGroups.jobById.get(source.id),
                  )}
                  <button
                    type="button"
                    class="inline-flex min-h-9 items-center gap-2 rounded-full border border-border bg-muted/40 px-3 text-sm font-medium transition hover:border-steel/50"
                    onclick={() => openConnector(source.id)}
                    ><span
                      aria-hidden="true"
                      class={`size-2 rounded-full ${status === "needs_action" ? "bg-coral" : status === "healthy" ? "bg-moss" : "bg-amber-500"}`}
                    ></span>{source.title}</button
                  >
                {/each}
                <button
                  type="button"
                  class="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-dashed border-border px-3 text-sm font-medium text-steel transition hover:border-steel/50"
                  onclick={() => {
                    addSourceOpen = true;
                    navigate("data-sources");
                  }}><Plus class="size-4" />新增</button
                >
              </div>
            </div>
          {/if}
        </div>
        <div class="grid min-w-0 gap-3">
          <button
            type="button"
            class="min-w-0 rounded-xl border border-border bg-card p-[17px] text-left shadow-xs transition hover:-translate-y-0.5 hover:border-ink/20 hover:shadow-sm"
            onclick={() => navigate("sync-notifications")}
          >
            <h2 class="text-base font-bold">預設同步排程</h2>
            <p class="mt-1 text-xl font-bold">{scheduleSummary}</p>
            <p class="mt-1 text-sm text-muted-foreground">
              {inheritedJobCount} 個連接器套用
            </p>
            <span class="mt-3 block text-sm font-semibold text-steel"
              >管理 →</span
            >
          </button>
          <button
            type="button"
            class="min-w-0 rounded-xl border border-border bg-card p-[17px] text-left shadow-xs transition hover:-translate-y-0.5 hover:border-ink/20 hover:shadow-sm"
            onclick={() => navigate("sync-notifications")}
          >
            <h2 class="text-base font-bold">通知設定</h2>
            <p class="mt-1 text-xl font-bold">{notificationSummary}</p>
            <p class="mt-1 text-sm text-muted-foreground">
              {notificationDescription}
            </p>
            <span class="mt-3 block text-sm font-semibold text-steel"
              >管理 →</span
            >
          </button>
        </div>
      </section>

      <section aria-label="其他設定" class="grid min-w-0 gap-4 md:grid-cols-2">
        <button
          type="button"
          class="min-w-0 rounded-xl border border-border bg-card p-[18px] text-left shadow-xs transition hover:-translate-y-0.5 hover:border-ink/20 hover:shadow-sm"
          onclick={() => navigate("exchange-rates")}
        >
          <h2 class="text-base font-bold">匯率</h2>
          <p
            class="mt-2 break-words text-sm leading-relaxed text-muted-foreground"
          >
            {ratesSummary}
          </p>
          <span class="mt-4 block text-sm font-semibold text-steel"
            >查看匯率 →</span
          >
        </button>
        <button
          type="button"
          class="min-w-0 rounded-xl border border-border bg-card p-[15px] text-left shadow-xs transition hover:-translate-y-0.5 hover:border-ink/20 hover:shadow-sm"
          onclick={() => navigate("classification-rules")}
        >
          <h2 class="text-base font-bold">分類</h2>
          <p class="mt-1 text-sm text-muted-foreground">{rulesSummary}</p>
          <span class="mt-3 block text-sm font-semibold text-steel"
            >開啟設定 →</span
          >
        </button>
      </section>
    </div>
  {/if}
</div>

<AddSourceDialog
  bind:open={addSourceOpen}
  sources={sourceGroups.available}
  connectedCount={linkedSources.length}
  onSelect={pickNewSource}
  onSelectedClose={focusConnectorDetail}
  preview={addSourcePreview}
/>
