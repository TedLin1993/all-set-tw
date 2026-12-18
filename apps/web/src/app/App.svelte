<script lang="ts">
  import { onMount, tick } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import {
    ArrowLeft,
    Repeat2,
    Ellipsis,
    Eye,
    EyeOff,
    RefreshCw,
    Smartphone,
    X,
  } from "@lucide/svelte";
  import {
    createQuery,
    QueryClientProvider,
    setIsRestoringContext,
  } from "@tanstack/svelte-query";
  import { connectorList } from "@taiwan-fin-hub/shared";
  import Overview from "@/features/overview/OverviewPage.svelte";
  import ReleaseHistoryDialog from "@/features/settings/components/ReleaseHistoryDialog.svelte";
  import type { ConnectorId } from "@/data/connectors/types";
  import {
    currentVersion,
    releaseHistory,
    releasesQuery,
  } from "@/data/releases/queries";
  import { createApiClient } from "@/shared/api/client";
  import { pullToRefresh } from "@/shared/actions/pull-to-refresh";
  import { swipeBack } from "@/shared/actions/swipe-back";
  import InstallGuideDialog from "@/shared/pwa/InstallGuideDialog.svelte";
  import {
    canOfferInstallGuide,
    dismissInstallBanner,
    installState,
    triggerInstallAction,
  } from "@/shared/pwa/install-state.svelte";
  import { moneyState } from "@/shared/state/money-visibility.svelte";
  import Button from "@/shared/ui/Button.svelte";
  import EmptyState from "@/shared/ui/EmptyState.svelte";
  import Icon from "@/shared/ui/Icon.svelte";
  import {
    mobilePrimaryViews,
    mobileSettingsLabels,
    navItems,
  } from "./navigation-config";
  import { parseRouteHash, routeHash } from "./navigation";
  import { createAppBadgeSync } from "./app-badge";
  import { recoverFromChunkLoadError } from "./chunk-reload";
  import { createVersionReload } from "./version-reload";
  import { queryClient, queryPersistence } from "./query-client";
  import type {
    MobileSettingsView,
    PrimaryView,
    RuntimeInfo,
    View,
  } from "./types";
  import "../styles.css";

  type LazyView = Exclude<View, "overview">;
  type PageKey = "assets" | "activity" | "settings";
  type LazyPageModule =
    | typeof import("@/features/assets/AssetsPage.svelte")
    | typeof import("@/features/activity/ActivityPage.svelte")
    | typeof import("@/features/settings/SettingsPage.svelte");
  type SettingsPageComponent =
    typeof import("@/features/settings/SettingsPage.svelte").default;

  const pageLoaders = {
    assets: () => import("@/features/assets/AssetsPage.svelte"),
    activity: () => import("@/features/activity/ActivityPage.svelte"),
    settings: () => import("@/features/settings/SettingsPage.svelte"),
  } satisfies Record<PageKey, () => Promise<LazyPageModule>>;
  const pagePromises: Partial<Record<PageKey, Promise<LazyPageModule>>> = {};
  const loadedPages = $state<Partial<Record<PageKey, LazyPageModule>>>({});

  let sessionExpired = $state(false);
  let sessionBannerDismissed = $state(false);
  const api = createApiClient({
    onSessionExpired: () => {
      sessionExpired = true;
      sessionBannerDismissed = false;
    },
    onSessionValid: () => {
      sessionExpired = false;
      sessionBannerDismissed = false;
    },
  });
  function reloadToAuthenticate() {
    window.location.reload();
  }
  const versionReload = createVersionReload({
    currentBuiltAt: __BUILD_INFO__.builtAt,
    enabled: !import.meta.env.DEV,
    isBusy: () => queryClient.isMutating() > 0,
  });
  // 本機快取還原前暫停所有 createQuery（不訂閱也不發請求），避免離線冷啟動時 API
  // 先失敗而閃現錯誤頁；IndexedDB 卡住時最多等 3 秒就照常查詢，還原完成後畫面仍會更新。
  let restoringQueryCache = $state(true);
  setIsRestoringContext({
    get current() {
      return restoringQueryCache;
    },
  });
  const restoreTimeout = setTimeout(() => (restoringQueryCache = false), 3_000);
  void queryPersistence.whenHydrated().then(() => {
    clearTimeout(restoreTimeout);
    restoringQueryCache = false;
  });
  const releases = createQuery(
    () => releasesQuery,
    () => queryClient,
  );
  const versions = $derived(releaseHistory(releases.data));
  const updateAvailable = $derived(versions[0].version !== currentVersion);
  const dismissedUpdateKey = "taiwan-fin-hub-dismissed-update";
  let dismissedUpdate = $state<string | null>(null);
  try {
    dismissedUpdate = localStorage.getItem(dismissedUpdateKey);
  } catch {
    // 瀏覽器限制儲存時，仍可在本次使用期間關閉提示。
  }

  function dismissUpdateBanner() {
    dismissedUpdate = versions[0].version;
    try {
      localStorage.setItem(dismissedUpdateKey, dismissedUpdate);
    } catch {
      // 保留記憶體中的版號。
    }
  }

  // Read the hash before the first render so deep links do not mount the
  // overview page and fire its queries first.
  const initialRoute = parseRouteHash(window.location.hash);
  let view = $state<View>(initialRoute?.view ?? "overview");
  let recurring = $state(initialRoute?.recurring ?? false);
  let recurringPanel =
    $state<
      ReturnType<
        typeof import("@/features/activity/components/RecurringExpenses.svelte").default
      >
    >();

  // 只保留已開啟的來源頁，直接載入子頁時不查詢背景的交易或總覽。
  let retainParent = $state(!initialRoute?.recurring);
  let connectorTarget = $state<ConnectorId | null>(
    initialRoute?.connectorId ?? null,
  );
  // 連接器詳情是否從「新增資料來源」面板選入；決定返回時要不要重新打開面板。
  let connectorFromAddSource = $state(false);
  let addSourceOpen = $state(false);
  let runtime = $state<RuntimeInfo>({ demoMode: false });
  let runtimeResolved = $state(false);
  const showInstallBanner = $derived(
    !recurring &&
      view === "overview" &&
      runtimeResolved &&
      !runtime.demoMode &&
      !installState.dismissed &&
      canOfferInstallGuide(),
  );
  const isMobileSetting = (v: View): v is MobileSettingsView =>
    Object.hasOwn(mobileSettingsLabels, v);
  const primaryViewOf = (v: View): PrimaryView =>
    v === "more" || isMobileSetting(v) ? "settings" : (v as PrimaryView);
  const navItemFor = (v: View) =>
    navItems.find((item) => item.view === primaryViewOf(v)) ?? navItems[0]!;
  const primaryView = $derived(primaryViewOf(view));

  function pageKey(next: LazyView): PageKey {
    if (next === "assets" || next === "activity") return next;
    return "settings";
  }

  function getPagePromise(key: PageKey) {
    let pending = pagePromises[key];
    if (!pending) {
      pending = pageLoaders[key]()
        .then((module) => {
          loadedPages[key] = module;
          return module;
        })
        .catch((error) => {
          delete pagePromises[key];
          throw error;
        });
      pagePromises[key] = pending;
    }
    return pending;
  }

  function preloadView(target: View) {
    if (target === "overview") return;
    void getPagePromise(pageKey(target)).catch(() => {});
  }

  const activeLazyKey = $derived<PageKey | null>(
    view === "overview" || !retainParent ? null : pageKey(view as LazyView),
  );
  const loadedPageModule = $derived(
    activeLazyKey ? loadedPages[activeLazyKey] : undefined,
  );
  const pagePromise = $derived.by(() => {
    if (!activeLazyKey) return Promise.resolve(undefined);
    return getPagePromise(activeLazyKey);
  });

  function retryPage() {
    // 保留完整重整作為備援：避免舊瀏覽器模組 map 快取失敗項目或新版部署後舊 chunk URL 無法恢復。
    window.location.reload();
  }

  const isStandalone = () =>
    document.documentElement.classList.contains("is-standalone");
  function getScrollTop(): number {
    if (isStandalone()) return document.getElementById("root")?.scrollTop ?? 0;
    return window.scrollY;
  }
  function setScrollTop(top: number, behavior: ScrollBehavior = "instant") {
    const options: ScrollToOptions = { top, behavior };
    if (isStandalone()) document.getElementById("root")?.scrollTo(options);
    else window.scrollTo(options);
  }
  function scrollToTop() {
    setScrollTop(0, "smooth");
  }

  const scrollPositions = new Map<string, number>();
  function scrollKeyFor(
    targetView: View,
    targetConnector: ConnectorId | null,
  ): string | null {
    if (
      targetView === "overview" ||
      targetView === "assets" ||
      targetView === "activity" ||
      targetView === "settings" ||
      targetView === "more"
    ) {
      return targetView;
    }
    if (targetView === "data-sources" && !targetConnector) {
      return "data-sources";
    }
    return null;
  }
  function saveCurrentScroll() {
    if (recurring) return;
    const key = scrollKeyFor(view, connectorTarget);
    if (key) scrollPositions.set(key, getScrollTop());
  }
  function restoreScrollFor(
    targetView: View,
    targetConnector: ConnectorId | null,
    resetScroll = false,
  ) {
    const key = resetScroll ? null : scrollKeyFor(targetView, targetConnector);
    const saved = key ? (scrollPositions.get(key) ?? 0) : 0;
    void tick().then(() => setScrollTop(saved, "instant"));
  }

  function openRecurring() {
    saveCurrentScroll();
    window.history.pushState(
      { recurringParent: view },
      "",
      routeHash(view, null, true),
    );
    recurring = true;
    restoreScrollFor(view, null, true);
  }
  function closeRecurring() {
    if (recurringPanel?.dismissDialog()) return;
    if (window.history.state?.recurringParent === view) {
      window.history.back();
      return;
    }
    window.history.replaceState(null, "", routeHash(view));
    recurring = false;
    retainParent = true;
    restoreScrollFor(view, null);
  }

  const PULL_REFRESH_MIN_MS = 450;
  let pullDistance = $state(0);
  let pullReady = $state(false);
  let pullRefreshing = $state(false);
  const pullVisible = $derived(pullDistance > 0 || pullRefreshing);
  const pullOffsetY = $derived(
    pullRefreshing ? 16 : Math.round(Math.min(72, pullDistance * 0.72) - 20),
  );
  const pullOpacity = $derived(
    pullRefreshing ? 1 : Math.min(1, pullDistance / 36),
  );
  async function handlePullRefresh() {
    pullRefreshing = true;
    pullDistance = 56;
    pullReady = false;
    const startedAt = Date.now();
    try {
      await Promise.allSettled([
        queryClient.invalidateQueries({ refetchType: "active" }),
        versionReload.check({ force: true }),
      ]);
    } finally {
      const remaining = PULL_REFRESH_MIN_MS - (Date.now() - startedAt);
      if (remaining > 0) {
        await new Promise((resolve) => setTimeout(resolve, remaining));
      }
      pullRefreshing = false;
      pullDistance = 0;
    }
  }

  onMount(() => {
    const replaceHash = (hash: string) => {
      window.history.replaceState(
        null,
        "",
        `${window.location.pathname}${window.location.search}${hash}`,
      );
    };
    const canonicalHash = routeHash(view, connectorTarget, recurring);
    if (!initialRoute || window.location.hash !== canonicalHash)
      replaceHash(canonicalHash);

    const handleHashChange = () => {
      const next = parseRouteHash(window.location.hash);
      if (!next) return;
      const nextHash = routeHash(next.view, next.connectorId, next.recurring);
      if (window.location.hash !== nextHash) replaceHash(nextHash);
      if (versionReload.flushPending()) return;
      if (
        next.view === view &&
        next.connectorId === connectorTarget &&
        !!next.recurring === recurring
      )
        return;
      saveCurrentScroll();
      recurring = !!next.recurring;
      retainParent = !recurring || next.view === view;
      view = next.view;
      connectorTarget = next.connectorId;
      connectorFromAddSource = false;
      void versionReload.check();
      restoreScrollFor(next.view, next.connectorId, recurring);
    };
    window.addEventListener("hashchange", handleHashChange);
    const stopVersionReload = versionReload.start();
    const appBadge = createAppBadgeSync(queryClient, {
      isDemoMode: () => runtime.demoMode,
    });
    const stopAppBadge = appBadge.start();

    // 首頁載入後利用空閒時間背景預載其餘分頁 chunk，避免切換分頁時出現載入中閃爍。
    const connection = (
      navigator as Navigator & { connection?: { saveData?: boolean } }
    ).connection;
    let cancelIdlePreload: (() => void) | undefined;
    if (!connection?.saveData) {
      const preloadLazyPages = () => {
        for (const key of ["assets", "activity", "settings"] as const) {
          void getPagePromise(key).catch(() => {});
        }
      };
      if (typeof window.requestIdleCallback === "function") {
        const handle = window.requestIdleCallback(preloadLazyPages, {
          timeout: 2000,
        });
        cancelIdlePreload = () => window.cancelIdleCallback(handle);
      } else {
        const timer = setTimeout(preloadLazyPages, 1200);
        cancelIdlePreload = () => clearTimeout(timer);
      }
    }

    void api
      .get<RuntimeInfo>("/api/runtime")
      .then((info) => {
        runtime = info;
        runtimeResolved = true;
        appBadge.sync();
        void queryPersistence.reconcileDemoMode(info.demoMode);
      })
      .catch(() => {
        runtime = { demoMode: false };
        runtimeResolved = true;
      });
    moneyState.hidden =
      localStorage.getItem("taiwan-fin-hub-money-hidden") === "true";
    return () => {
      cancelIdlePreload?.();
      stopAppBadge();
      stopVersionReload();
      window.removeEventListener("hashchange", handleHashChange);
    };
  });
  function navigate(
    next: View,
    targetConnector?: ConnectorId,
    options?: { fromAddSource?: boolean; resetScroll?: boolean },
  ) {
    const nextConnector =
      next === "data-sources" ? (targetConnector ?? null) : null;
    if (next === view && nextConnector === connectorTarget) {
      if (recurring) return closeRecurring();
      scrollToTop();
      return;
    }
    const enteringSubpage =
      isMobileSetting(next) &&
      !(view === "data-sources" && connectorTarget && next === "data-sources");
    saveCurrentScroll();
    recurring = false;
    retainParent = true;
    view = next;
    connectorTarget = nextConnector;
    connectorFromAddSource = Boolean(connectorTarget && options?.fromAddSource);
    const nextHash = routeHash(next, connectorTarget);
    if (window.location.hash !== nextHash) {
      if (isStandalone()) {
        window.history.replaceState(
          null,
          "",
          `${window.location.pathname}${window.location.search}${nextHash}`,
        );
      } else {
        window.location.hash = nextHash;
      }
    }
    if (versionReload.flushPending()) return;
    void versionReload.check();
    restoreScrollFor(
      next,
      connectorTarget,
      Boolean(options?.resetScroll || enteringSubpage),
    );
  }
  function navigateBack(resetScroll = false) {
    if (!backTarget) return;
    const reopenAddSource = backTarget.addSource;
    navigate(backTarget.view, undefined, { resetScroll });
    if (reopenAddSource) addSourceOpen = true;
  }
  // 手機設定子頁的返回目標：連接器詳情回到資料來源清單；若是從「新增資料來源」選進來，
  // 則回到資料來源並重新打開新增面板。其他子頁回到「更多」。
  const backTarget = $derived<{ view: View; addSource: boolean } | null>(
    view === "data-sources" && connectorTarget
      ? { view: "data-sources", addSource: connectorFromAddSource }
      : isMobileSetting(view)
        ? { view: "more", addSource: false }
        : null,
  );

  // 跟手返回：目前頁面跟著手指往右，底下暫時掛上返回目標的頁面；放開後動畫收尾。
  // 只在手機版版面啟用，較寬的版面維持放開後直接返回。
  const PAGE_SWIPE_SETTLE_MS = 220;
  const mobileLayout = new MediaQuery("(width < 744px)");
  let pageSwipe = $state<{
    phase: "dragging" | "settling" | "committing";
    offset: number;
  } | null>(null);
  let pageSwipeTimer: ReturnType<typeof setTimeout> | undefined;
  const pageSwipeProgress = $derived(
    pageSwipe ? Math.min(1, pageSwipe.offset / window.innerWidth) : 0,
  );
  function dragPage(distance: number) {
    if (pageSwipe?.phase === "committing") return;
    clearTimeout(pageSwipeTimer);
    pageSwipe = { phase: "dragging", offset: distance };
  }
  function settlePage(commit: boolean) {
    if (pageSwipe?.phase === "committing") return;
    clearTimeout(pageSwipeTimer);
    pageSwipe = {
      phase: commit ? "committing" : "settling",
      offset: commit ? window.innerWidth : 0,
    };
    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    pageSwipeTimer = setTimeout(
      () => {
        if (commit) {
          // 底層頁面顯示在頂端；先瞬間捲回頂端，換頁後才不會看到平滑捲動。
          document.getElementById("root")?.scrollTo({ top: 0 });
          navigateBack(true);
        }
        pageSwipe = null;
      },
      reduceMotion ? 0 : PAGE_SWIPE_SETTLE_MS,
    );
  }
  function toggleMoneyVisibility() {
    moneyState.hidden = !moneyState.hidden;
    localStorage.setItem(
      "taiwan-fin-hub-money-hidden",
      String(moneyState.hidden),
    );
  }
</script>

{#snippet pageHeader(headerView: View, headerConnector: ConnectorId | null)}
  {@const headerSetting = isMobileSetting(headerView)
    ? mobileSettingsLabels[headerView]
    : undefined}
  {@const headerPrimary = primaryViewOf(headerView)}
  {@const headerNav = navItemFor(headerView)}
  {@const headerConnectorTitle =
    headerView === "data-sources" && headerConnector
      ? connectorList.find((source) => source.id === headerConnector)?.title
      : undefined}
  <header
    class="sticky top-0 z-20 border-b border-ink/10 bg-paper pt-[env(safe-area-inset-top)] max-md:bg-paper/95 max-md:backdrop-blur-sm xl:static xl:bg-transparent xl:pt-0"
  >
    <div
      class="mx-auto flex max-w-[1440px] flex-col gap-3 px-4 py-4 sm:px-6 xl:px-8 xl:py-6"
    >
      <div class="flex items-center justify-between gap-3">
        <div class="min-w-0">
          {#if recurring}
            <div class="flex items-center gap-3">
              <button
                class="inline-flex min-h-10 items-center gap-1 text-sm font-medium text-steel"
                onclick={closeRecurring}
              >
                <ArrowLeft class="size-4" />{view === "overview"
                  ? "返回總覽"
                  : "返回活動"}</button
              >
              <h1
                class="border-l border-ink/15 pl-3 text-xl font-semibold tracking-tight sm:text-2xl xl:text-3xl"
              >
                定期支出
              </h1>
            </div>
          {:else if headerSetting}
            <div class="flex items-center gap-2 md:block">
              <button
                aria-label={headerView === "data-sources" && headerConnector
                  ? connectorFromAddSource
                    ? "返回新增資料來源"
                    : "返回資料來源清單"
                  : "返回更多"}
                class="flex size-10 shrink-0 items-center justify-center rounded-full text-xl text-ink transition-transform hover:bg-ink/5 active:scale-95 motion-reduce:active:scale-100 md:hidden"
                onclick={() => navigateBack()}>←</button
              >
              <h1
                class="truncate text-2xl font-semibold tracking-tight outline-none xl:text-3xl"
                data-page-title
                tabindex="-1"
              >
                <!-- 手機版連接器詳情以連接器名稱當頁首標題；上一層名稱由返回鍵的標籤表達。 -->
                <span class="md:hidden"
                  >{headerConnectorTitle ?? headerSetting.label}</span
                >
                <span class="hidden md:inline">設定</span>
              </h1>
            </div>
          {:else}
            <h1
              class="truncate text-2xl font-semibold tracking-tight xl:text-3xl"
            >
              <span class="md:hidden"
                >{headerView === "more"
                  ? "更多"
                  : headerPrimary === "overview"
                    ? "資產總覽"
                    : headerPrimary === "activity"
                      ? "所有活動"
                      : (headerNav.pageTitle ?? headerNav.label)}</span
              ><span class="hidden md:inline"
                >{headerNav.pageTitle ?? headerNav.label}</span
              >
            </h1>
          {/if}
          {#if !recurring}<p
              class="mt-1 hidden text-sm leading-6 text-subtle md:block"
            >
              {headerSetting?.description ?? headerNav.description}
            </p>{/if}
        </div>
        {#if headerView !== "about" && headerView !== "ai-assistant"}
          <div class="flex shrink-0 items-center gap-2">
            {#if headerView === "activity" && !recurring}
              <button
                class="inline-flex min-h-10 items-center gap-1.5 rounded-full bg-steel/10 px-3 text-sm font-semibold text-steel hover:bg-steel/15"
                onclick={openRecurring}
                ><Repeat2 class="size-4" />定期支出</button
              >
            {/if}
            <Button
              class={headerSetting
                ? "hidden rounded-full md:inline-flex"
                : "rounded-full"}
              aria-label={moneyState.hidden ? "顯示金額" : "隱藏金額"}
              onclick={toggleMoneyVisibility}
              size="icon"
              variant="secondary"
              ><Icon
                icon={moneyState.hidden ? Eye : EyeOff}
                size="lg"
              /></Button
            >
          </div>
        {/if}
      </div>
    </div>
  </header>
{/snippet}

{#snippet lazyPageContent(module: LazyPageModule)}
  {#if view === "assets"}
    {@const Page =
      module.default as typeof import("@/features/assets/AssetsPage.svelte").default}
    <Page {api} />
  {:else if view === "activity"}
    {@const Page =
      module.default as typeof import("@/features/activity/ActivityPage.svelte").default}
    <Page {api} subpageOpen={recurring} />
  {:else}
    {@const Page =
      module.default as typeof import("@/features/settings/SettingsPage.svelte").default}
    <Page
      {api}
      history={versions}
      demoMode={runtime.demoMode}
      {connectorTarget}
      mobileView={view === "more"
        ? "more"
        : isMobileSetting(view)
          ? view
          : undefined}
      {navigate}
      bind:addSourceOpen
    />
  {/if}
{/snippet}

<QueryClientProvider client={queryClient}>
  <div
    class="min-h-screen bg-paper text-ink xl:grid xl:grid-cols-[240px_minmax(0,1fr)]"
    use:swipeBack={{
      enabled: isStandalone() && (recurring || backTarget !== null),
      onBack: recurring
        ? closeRecurring
        : mobileLayout.current
          ? () => settlePage(true)
          : () => navigateBack(),
      onDrag: mobileLayout.current && !recurring ? dragPage : undefined,
      onCancel: () => settlePage(false),
    }}
    use:pullToRefresh={{
      enabled: isStandalone() && !pageSwipe,
      getScrollTop,
      avoidLeftEdge: recurring || backTarget !== null,
      onPull: (distance, ready) => {
        pullDistance = distance;
        pullReady = ready;
      },
      onRefresh: handlePullRefresh,
    }}
  >
    <aside
      class="hidden border-r border-white/10 bg-inverse px-6 py-7 text-white xl:sticky xl:top-0 xl:flex xl:h-dvh xl:flex-col xl:overflow-y-auto"
    >
      <div class="px-2">
        <h1 class="text-xl font-semibold tracking-normal">不用記帳</h1>
        <p
          class="mt-2 text-xs font-semibold uppercase tracking-[0.16em] text-steel/90"
        >
          ALL SET
        </p>
      </div>
      <nav class="my-6 grid gap-1">
        {#each navItems as item (item.view)}
          {@const NavIcon = item.icon}
          <button
            class={`flex min-h-11 items-center gap-3 rounded-lg px-3 text-left text-sm font-medium transition ${primaryView === item.view ? "bg-white/10 text-white" : "text-white/65 hover:bg-white/5 hover:text-white"}`}
            aria-current={primaryView === item.view ? "page" : undefined}
            onpointerdown={() => preloadView(item.view)}
            onclick={() => navigate(item.view)}
          >
            <NavIcon class="size-[22px] shrink-0 stroke-[1.8]" />{item.label}
          </button>
        {/each}
      </nav>
      <div class="mt-auto shrink-0 border-t border-white/10 pt-3">
        <ReleaseHistoryDialog history={versions} variant="sidebar" />
      </div>
    </aside>

    {#if pageSwipe && backTarget}
      <div
        aria-hidden="true"
        class={`pointer-events-none fixed inset-0 overflow-hidden bg-paper ${pageSwipe.phase === "dragging" ? "" : "transition-transform duration-200 ease-out motion-reduce:transition-none"}`}
        inert
        style:transform={`translateX(${(pageSwipeProgress - 1) * 30}%)`}
      >
        {#if backTarget.addSource}
          {#await getPagePromise("settings") then module}
            {@const Page = module.default as SettingsPageComponent}
            <Page
              {api}
              history={versions}
              demoMode={runtime.demoMode}
              mobileView="data-sources"
              {navigate}
              addSourcePreview
            />
          {/await}
        {:else}
          {@render pageHeader(backTarget.view, null)}
          <main class="mx-auto max-w-[1440px] px-4 pb-5 pt-0 sm:px-6">
            {#await getPagePromise("settings") then module}
              {@const Page = module.default as SettingsPageComponent}
              <Page
                {api}
                history={versions}
                demoMode={runtime.demoMode}
                connectorTarget={null}
                mobileView={backTarget.view === "more"
                  ? "more"
                  : "data-sources"}
                {navigate}
              />
            {/await}
          </main>
        {/if}
        <div
          class={`absolute inset-0 bg-inverse ${pageSwipe.phase === "dragging" ? "" : "transition-opacity duration-200 ease-out motion-reduce:transition-none"}`}
          style:opacity={(1 - pageSwipeProgress) * 0.12}
        ></div>
      </div>
    {/if}

    <div
      class={`min-w-0 pb-[calc(5rem+max(env(safe-area-inset-bottom)-0.75rem,0px))] md:pb-20 ${pageSwipe ? "relative z-10 min-h-dvh bg-paper shadow-[-12px_0_32px_rgba(31,41,51,0.16)]" : ""} ${pageSwipe && pageSwipe.phase !== "dragging" ? "transition-transform duration-200 ease-out motion-reduce:transition-none" : ""}`}
      style:transform={pageSwipe
        ? `translateX(${pageSwipe.offset}px)`
        : undefined}
    >
      <!-- 讓 WebKit 在頂端辨識到不透明的吸頂列，捲動時由頁首蓋過導覽列。 -->
      <div
        class="no-scrollbar hidden border-b border-ink/10 bg-paper px-4 py-2 [html.is-standalone_&]:sticky [html.is-standalone_&]:top-0 md:flex md:items-center md:gap-1 md:overflow-x-auto xl:hidden"
      >
        {#each navItems as item (item.view)}
          {@const NavIcon = item.icon}
          <button
            class={`flex min-h-10 items-center gap-2 rounded-lg px-3 text-sm font-medium ${primaryView === item.view ? "bg-inverse text-white" : "text-subtle hover:bg-ink/5"}`}
            onpointerdown={() => preloadView(item.view)}
            onclick={() => navigate(item.view)}
            ><NavIcon class="size-4" />{item.label}</button
          >
        {/each}
        <ReleaseHistoryDialog history={versions} class="ml-auto shrink-0" />
      </div>
      {#if pullVisible}
        <div
          aria-live="polite"
          class={`pointer-events-none fixed inset-x-0 top-0 z-40 flex justify-center pt-[env(safe-area-inset-top)] ${pullRefreshing ? "transition-[transform,opacity] duration-200 ease-out motion-reduce:transition-none" : ""}`}
          style:opacity={pullOpacity}
          style:transform={`translateY(${pullOffsetY}px) scale(${pullReady || pullRefreshing ? 1 : 0.94})`}
        >
          <span
            class={`inline-flex items-center gap-2 rounded-full border bg-card/95 px-3.5 py-1.5 text-xs font-medium shadow-md backdrop-blur-sm ${pullReady || pullRefreshing ? "border-steel/35 text-ink" : "border-ink/10 text-subtle"}`}
          >
            <RefreshCw
              class={`size-3.5 ${pullRefreshing ? "animate-spin text-steel" : pullReady ? "text-steel" : ""}`}
              style={!pullRefreshing
                ? `transform: rotate(${Math.min(360, pullDistance * 4)}deg)`
                : undefined}
            />
            {pullRefreshing
              ? "正在更新資料…"
              : pullReady
                ? "放開立即更新"
                : "下拉更新資料"}
          </span>
        </div>
      {/if}
      {@render pageHeader(view, connectorTarget)}
      {#if sessionExpired && !sessionBannerDismissed}
        <div
          class="border-b border-amber-200 bg-amber-50 text-amber-900"
          role="alert"
        >
          <div
            class="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-sm sm:px-6 xl:px-8"
          >
            <p class="min-w-0 flex-1">
              登入工作階段已過期，請重新登入以更新最新資料。
            </p>
            <div class="flex shrink-0 items-center gap-2">
              <Button onclick={reloadToAuthenticate} size="sm" variant="default"
                >重新登入</Button
              >
              <button
                aria-label="關閉登入過期提示"
                class="flex size-8 items-center justify-center rounded-full text-amber-800 hover:bg-amber-200/50"
                onclick={() => (sessionBannerDismissed = true)}
                type="button"
              >
                <X class="size-4" />
              </button>
            </div>
          </div>
        </div>
      {/if}

      {#if mobileLayout.current && !recurring && view === "overview" && updateAvailable && dismissedUpdate !== versions[0].version}
        <div
          class="mx-4 mt-3 flex items-center rounded-xl bg-steel/10 text-steel sm:mx-6"
        >
          <ReleaseHistoryDialog history={versions} variant="banner" />
          <button
            type="button"
            aria-label="關閉新版提示"
            class="grid size-11 shrink-0 place-items-center rounded-xl hover:bg-steel/10 focus-visible:outline-2 focus-visible:outline-ring"
            onclick={dismissUpdateBanner}
          >
            <X aria-hidden="true" class="size-4" />
          </button>
        </div>
      {/if}

      {#if showInstallBanner}
        <section
          aria-label="加入主畫面引導"
          class="mx-auto mt-3 max-w-[1440px] px-4 sm:px-6 xl:px-8"
        >
          <div
            class="flex items-center justify-between gap-3 rounded-xl border border-ink/10 bg-card px-3.5 py-3 shadow-xs"
          >
            <div class="flex min-w-0 items-center gap-3">
              <span
                class="flex size-9 shrink-0 items-center justify-center rounded-xl bg-steel/10 text-steel"
              >
                <Smartphone aria-hidden="true" class="size-5" />
              </span>
              <div class="min-w-0">
                <p class="text-sm font-semibold">加入主畫面</p>
                <p class="mt-0.5 text-xs text-subtle">
                  全螢幕、離線秒開與推播通知
                </p>
              </div>
            </div>
            <div class="flex shrink-0 items-center gap-1.5">
              <Button
                onclick={() => void triggerInstallAction()}
                size="sm"
                variant="default"
              >
                {installState.canPrompt ? "安裝" : "查看步驟"}
              </Button>
              <button
                aria-label="關閉加入主畫面提示"
                class="flex size-8 items-center justify-center rounded-full text-subtle hover:bg-ink/5"
                onclick={dismissInstallBanner}
                type="button"
              >
                <X aria-hidden="true" class="size-4" />
              </button>
            </div>
          </div>
        </section>
      {/if}

      <main
        class="mx-auto max-w-[1440px] px-4 pb-5 pt-0 sm:px-6 md:py-5 xl:px-8 xl:py-6"
      >
        {#if recurring}
          <div class="grid min-w-0 grid-cols-1 gap-4 pt-3 md:pt-0">
            {#await import("@/features/activity/components/RecurringExpenses.svelte")}
              <EmptyState title="載入定期支出中" body="正在準備內容。" />
            {:then module}
              {@const RecurringExpenses = module.default}
              <RecurringExpenses {api} bind:this={recurringPanel} />
            {:catch}
              <Button onclick={retryPage}>重新載入定期支出</Button>
            {/await}
          </div>
        {/if}
        {#if retainParent}
          <div hidden={recurring}>
            {#if view === "overview"}
              <Overview
                {api}
                {openRecurring}
                {navigate}
                openAsset={(assetSection, paymentTarget) => {
                  navigate("assets", undefined, { resetScroll: true });
                  window.history.replaceState(
                    { ...window.history.state, assetSection, paymentTarget },
                    "",
                  );
                }}
                openActivity={(
                  activityEntry,
                  activityMonth,
                  expenseCategory,
                ) => {
                  navigate("activity", undefined, { resetScroll: true });
                  window.history.replaceState(
                    {
                      ...window.history.state,
                      activityEntry,
                      activityMonth,
                      expenseCategory,
                    },
                    "",
                  );
                }}
              />
            {:else if loadedPageModule}
              {@render lazyPageContent(loadedPageModule)}
            {:else}
              {#await pagePromise}
                <EmptyState title="載入頁面中" body="正在準備內容。" />
              {:then module}
                {#if module}
                  {@render lazyPageContent(module)}
                {/if}
              {:catch error}
                {@const recovered = recoverFromChunkLoadError(error)}
                {#if recovered}
                  <EmptyState title="偵測到新版本" body="正在重新整理頁面。" />
                {:else}
                  <section
                    class="min-w-0 py-16"
                    role="alert"
                    aria-live="assertive"
                  >
                    <h2 class="text-base font-semibold tracking-tight">
                      頁面載入失敗
                    </h2>
                    <p class="mt-2 text-caption text-subtle">請再試一次。</p>
                    <Button class="mt-5" variant="outline" onclick={retryPage}
                      >重新載入</Button
                    >
                  </section>
                {/if}
              {/await}
            {/if}
          </div>{/if}
      </main>
      <footer
        class="mx-auto hidden max-w-[1440px] border-t border-ink/8 px-4 py-6 sm:px-6 md:block xl:px-8"
      >
        <p class="text-xs leading-relaxed text-ink/35">
          <strong class="font-medium text-ink/50">免責聲明：</strong
          >本程式僅供個人研究與自用，未與臺灣集中保管結算所、財政部、金融監督管理委員會、各銀行或任何金融機構合作，亦未獲前述機構授權或背書。本程式所呈現的資料以您自行提供之憑證取得，作者不保證資料的即時性、正確性與完整性，亦不對因使用本程式所產生的任何直接或間接損失負責。請勿將本程式用於任何商業用途。
        </p>
      </footer>
    </div>

    <nav
      aria-label="主要導覽"
      class="fixed inset-x-0 bottom-0 z-50 grid grid-cols-4 gap-1 border-t border-ink/10 bg-inverse pl-[max(env(safe-area-inset-left),0.5rem)] pr-[max(env(safe-area-inset-right),0.5rem)] pb-[max(calc(env(safe-area-inset-bottom)-0.3125rem),0.8125rem)] pt-[0.1875rem] text-white shadow-[0_-8px_28px_rgba(31,41,51,0.12)] md:hidden"
    >
      {#each mobilePrimaryViews as mobileView (mobileView)}
        {@const item = navItems.find(
          (candidate) => candidate.view === mobileView,
        )!}{@const NavIcon = item.icon}
        <button
          class={`flex min-h-11 min-w-0 flex-col items-center justify-center gap-0.5 rounded-xl px-1 text-[11px] font-medium transition active:scale-[0.96] motion-reduce:active:scale-100 ${primaryView === item.view ? "bg-white/10 text-white" : "text-white/65"}`}
          onpointerdown={() => preloadView(item.view)}
          onclick={() => navigate(item.view)}
          ><NavIcon class="size-5" />{item.shortLabel}</button
        >
      {/each}
      <button
        class={`flex min-h-11 min-w-0 flex-col items-center justify-center gap-0.5 rounded-xl px-1 text-[11px] font-medium transition active:scale-[0.96] motion-reduce:active:scale-100 ${view === "more" || !mobilePrimaryViews.includes(primaryView) ? "bg-white/10 text-white" : "text-white/65"}`}
        onpointerdown={() => preloadView("more")}
        onclick={() => navigate("more")}
        ><span class="relative"
          ><Ellipsis class="size-5" />{#if updateAvailable}<span
              aria-hidden="true"
              class="absolute -top-0.5 -right-1 size-2.5 rounded-full bg-destructive ring-2 ring-inverse"
            ></span>{/if}</span
        >更多{#if updateAvailable}<span class="sr-only">（有新版本）</span
          >{/if}</button
      >
    </nav>
    <InstallGuideDialog />
  </div>
</QueryClientProvider>
