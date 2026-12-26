<script lang="ts">
  import {
    canUseRecurringSource,
    type CashFlowInclusion,
    buildActivityItems,
    formatPreciseNumber,
    invoiceRuleSummary,
    STALE_CARD_AUTHORIZATION_MAX_DAYS,
  } from "@taiwan-fin-hub/shared";
  import { onMount, tick } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import {
    createMutation,
    createInfiniteQuery,
    createQuery,
    useQueryClient,
    type InfiniteData,
  } from "@tanstack/svelte-query";
  import {
    Search,
    ArrowDown,
    Check,
    Link2,
    Repeat2,
    Unlink2,
    ArrowLeft,
    ChevronRight,
    StickyNote,
    X,
  } from "@lucide/svelte";
  import Button from "@/shared/ui/Button.svelte";
  import Checkbox from "@/shared/ui/Checkbox.svelte";
  import EmptyState from "@/shared/ui/EmptyState.svelte";
  import Badge from "@/shared/ui/Badge.svelte";
  import Input from "@/shared/ui/Input.svelte";
  import Select from "@/shared/ui/Select.svelte";
  import Switch from "@/shared/ui/Switch.svelte";
  import TabsList from "@/shared/ui/TabsList.svelte";
  import TabsTrigger from "@/shared/ui/TabsTrigger.svelte";
  import {
    activityBoundsQuery,
    activitySearchQuery,
    type ActivitySearchPage,
  } from "@/data/activity/queries";
  import ActivityMonthPicker from "./components/ActivityMonthPicker.svelte";
  import ActivityAmountFilter from "./components/ActivityAmountFilter.svelte";
  import ActivitySearchFilters from "./components/ActivitySearchFilters.svelte";
  import SearchHighlight from "./components/SearchHighlight.svelte";
  import CategoryBadge from "./components/CategoryBadge.svelte";
  import ActivityAmount from "./components/ActivityAmount.svelte";
  import ActivityCategoryChart from "./components/ActivityCategoryChart.svelte";
  import ActivityNoteEditor from "./components/ActivityNoteEditor.svelte";
  import CalculationUpdateDialog from "./components/CalculationUpdateDialog.svelte";
  import CategoryUpdateDialog from "./components/CategoryUpdateDialog.svelte";
  import CashFlowTrend from "./components/CashFlowTrend.svelte";
  import CategoryDetailSheet from "./components/CategoryDetailSheet.svelte";
  import type { ApiClient } from "@/shared/api/client";
  import { queryKeys } from "@/shared/api/query-keys";
  import { isFailedWithoutData } from "@/shared/api/query-state";
  import { exchangeRatesQuery } from "@/data/assets/queries";
  import {
    bankRangeQuery,
    bankTransactionsByIdsQuery,
  } from "@/data/bank/queries";
  import type { BankData, BankTransactionRow } from "@/data/bank/types";
  import { classificationCategoriesQuery } from "@/data/classification/queries";
  import { investmentTransactionsRangeQuery } from "@/data/investments/queries";
  import {
    invoiceDetailQuery,
    invoiceMatchingRulesQuery,
    invoiceTransactionMappingsQuery,
    invoicesRangeQuery,
  } from "@/data/invoices/queries";
  import type {
    InvoiceSummaryRow,
    InvoiceTransactionPreference,
  } from "@/data/invoices/types";
  import type {
    ActivityItem,
    CalculationUpdateInput,
    PendingCalculationUpdate,
    PendingCategoryUpdate,
  } from "./model/types";
  import {
    activityDateKey,
    activityStatusLabel,
    currentActivityMonthKey,
    formatActivityDate,
    formatActivityDateGroup,
    formatActivityTime,
    groupActivitiesByDate,
  } from "./model/list";
  import {
    filterActivities,
    isCountedUnmatchedInvoice,
    type ActivityCategoryFilter,
    type ActivityFlowFilter,
    type ActivitySourceFilter,
  } from "./model/filter";
  import {
    buildActivityCategorySlices,
    activityFlowTotalTwd,
    activityDisplayAmount,
    activityAmountTwd,
  } from "./model/chart";
  import {
    deduplicateBankTransactions,
    invoiceTransactionCandidates,
    invoiceTransactionDayGap,
    matchInvoicesToTransactions,
    MANUAL_INVOICE_MATCH_MAX_DAYS,
    MANUAL_INVOICE_MATCH_MAX_EARLY_DAYS,
    missingLinkedTransactionIds,
  } from "@/data/activity/matching";
  import { getActivityDataStatus } from "./model/load-status";
  import { createCategorySheet } from "./model/category-sheet.svelte";
  import {
    flowAmountSign,
    formatCurrency,
    formatDate,
    rateMap,
  } from "@/shared/format/financial";
  import {
    monthRangeEndingAt,
    recentMonthKeys,
    shiftMonth,
  } from "@/shared/date-range";
  let {
    api,
    subpageOpen,
    openRecurring,
  }: {
    api: ApiClient;
    subpageOpen: boolean;
    openRecurring: () => void;
  } = $props();
  const isDesktop = new MediaQuery("(min-width: 744px)");
  const initialSelectedMonth = currentActivityMonthKey();
  // Keep API ranges and month options anchored to the same Taipei month key.
  const activityMonthAnchor = new Date(
    `${initialSelectedMonth}-15T12:00:00+08:00`,
  );
  // 只在進入活動頁時套用總覽捷徑，後續由使用者自由切換篩選與檢視。
  const entry: unknown = window.history.state?.activityEntry;
  const hasShortcutEntry =
    entry === "income" || entry === "expense" || entry === "analysis";
  const rawShortcutMonth: unknown = window.history.state?.activityMonth;
  const shortcutMonth =
    hasShortcutEntry &&
    typeof rawShortcutMonth === "string" &&
    /^\d{4}-(0[1-9]|1[0-2])$/.test(rawShortcutMonth) &&
    rawShortcutMonth >= "2000-01" &&
    rawShortcutMonth <= initialSelectedMonth
      ? rawShortcutMonth
      : initialSelectedMonth;
  let selectedMonth = $state(shortcutMonth);
  let activityView = $state<"list" | "analysis">(
    entry === "analysis" ? "analysis" : "list",
  );
  const bounds = createQuery(() => activityBoundsQuery(() => api));
  const recentRange = monthRangeEndingAt(initialSelectedMonth, 6);
  const firstYear = $derived(
    Math.min(
      Number((bounds.data?.earliestMonth ?? recentRange.from).slice(0, 4)),
      Number(shortcutMonth.slice(0, 4)),
      Number(initialSelectedMonth.slice(0, 4)),
    ),
  );
  let trendEnd = $state(
    shortcutMonth < recentRange.from ? shortcutMonth : initialSelectedMonth,
  );
  const activityRange = $derived(monthRangeEndingAt(trendEnd, 6));
  // 手動配對允許發票日前 14 天至後 45 天的交易，跨月時保留兩端候選，不納入所選月份的統計。
  const matchingEnd = $derived(shiftMonth(activityRange.to, 2));
  const matchingRange = $derived({
    from: shiftMonth(activityRange.from, -1),
    to: matchingEnd < initialSelectedMonth ? matchingEnd : initialSelectedMonth,
  });
  const bank = createQuery(() => bankRangeQuery(() => api, matchingRange));
  const invoices = createQuery(() =>
    invoicesRangeQuery(() => api, matchingRange),
  );
  const invoiceMappings = createQuery(() =>
    invoiceTransactionMappingsQuery(() => api, matchingRange),
  );
  const invoiceRules = createQuery(() => invoiceMatchingRulesQuery(() => api));
  const trades = createQuery(() =>
    investmentTransactionsRangeQuery(() => api, activityRange),
  );
  const rates = createQuery(() => exchangeRatesQuery(() => api));
  const categoryRows = createQuery(() =>
    classificationCategoriesQuery(() => api),
  );
  const qc = useQueryClient();
  let flow = $state<ActivityFlowFilter>(
    entry === "income" || entry === "expense" ? entry : "all",
  );
  /** 從月收支摘要開啟的檢查清單，與收支、分類篩選互斥。 */
  let reviewList = $state<ReviewList | null>(null);
  const showExcludedKey = "taiwan-fin-hub-activity-show-excluded";
  /** 月份明細是否一併列出不計入收支的活動，記在此裝置。 */
  let showExcluded = $state(readShowExcluded());
  function readShowExcluded() {
    try {
      return localStorage.getItem(showExcludedKey) === "true";
    } catch {
      return false;
    }
  }
  function setShowExcluded(value: boolean) {
    showExcluded = value;
    reviewList = null;
    try {
      localStorage.setItem(showExcludedKey, String(showExcluded));
    } catch {
      // 無法儲存時只套用於本次開啟。
    }
  }
  let source = $state<ActivitySourceFilter>("all");
  let search = $state("");
  type ReviewList = "excluded" | "unmatchedInvoices";
  const analysisFlows = ["expense", "income"] as const;
  let monthlySummary = $state<HTMLElement>();
  let submittedSearch = $state("");
  let searchTime = $state("all");
  let searchFrom = $state("");
  let searchTo = $state("");
  let searchCategory = $state("");
  let minAmount = $state<number>();
  let maxAmount = $state<number>();
  let cashFlowInclusion = $state<CashFlowInclusion>("all");
  const amountLabel = $derived.by(() => {
    const min = minAmount?.toLocaleString("zh-TW");
    const max = maxAmount?.toLocaleString("zh-TW");
    if (min && max) return min === max ? `$${min}` : `$${min} ～ $${max}`;
    return min ? `$${min} 以上` : max ? `$${max} 以下` : "";
  });
  const searching = $derived(Boolean(submittedSearch || amountLabel));
  const searchDates = $derived.by(() => {
    if (searchTime === "month") {
      const [year, month] = selectedMonth.split("-").map(Number);
      return {
        from: `${selectedMonth}-01`,
        to: `${selectedMonth}-${new Date(year, month, 0).getDate()}`,
      };
    }
    if (searchTime === "custom") return { from: searchFrom, to: searchTo };
    if (searchTime === "year")
      return {
        from: `${initialSelectedMonth.slice(0, 4)}-01-01`,
        to: `${initialSelectedMonth.slice(0, 4)}-12-31`,
      };
    if (searchTime === "12months") {
      const date = new Date(activityMonthAnchor);
      date.setMonth(date.getMonth() - 11);
      return {
        from: `${currentActivityMonthKey(date)}-01`,
        to: activityDateKey({
          date: new Date().toISOString(),
          dateHasTime: true,
          source: "bank",
        }),
      };
    }
    return { from: "", to: "" };
  });
  const invalidSearchDates = $derived(
    Boolean(
      searchDates.from && searchDates.to && searchDates.from > searchDates.to,
    ),
  );
  const searchResults = createInfiniteQuery(() =>
    activitySearchQuery(() => api, submittedSearch, {
      from: searchDates.from,
      to: searchDates.to,
      source,
      flow,
      category: searchCategory,
      minAmount,
      maxAmount,
      cashFlowInclusion,
    }),
  );
  // Adjacent result pages can share a day and therefore repeat matching context.
  function uniqueRows<T extends { id: string }>(rows: T[]): T[] {
    return [...new Map(rows.map((row) => [row.id, row])).values()];
  }
  const bankData = $derived(
    searching
      ? {
          accounts: searchResults.data?.pages[0]?.bank.accounts ?? [],
          transactions: uniqueRows(
            searchResults.data?.pages.flatMap(
              (page) => page.bank.transactions,
            ) ?? [],
          ),
        }
      : bank.data,
  );
  const invoiceData = $derived(
    searching
      ? uniqueRows(
          searchResults.data?.pages.flatMap((page) => page.invoices) ?? [],
        )
      : invoices.data,
  );
  // 區間內發票連結到區間前的刷卡時，補讀那筆交易才能配對；它本身不在區間內呈現。
  const linkedTransactions = createQuery(() =>
    bankTransactionsByIdsQuery(
      () => api,
      !searching && bank.data && invoices.data && invoiceMappings.data
        ? missingLinkedTransactionIds(
            bank.data.transactions,
            invoices.data,
            invoiceMappings.data,
          )
        : [],
    ),
  );
  const tradeData = $derived(
    searching
      ? uniqueRows(
          searchResults.data?.pages.flatMap((page) => page.trades) ?? [],
        )
      : trades.data,
  );
  let savedMonthly: {
    selectedMonth: string;
    trendEnd: string;
    flow: ActivityFlowFilter;
    category: ActivityCategoryFilter | null;
    reviewList: ReviewList | null;
    scroll: number;
    rootScroll: number;
  } | null = null;
  function saveMonthly() {
    savedMonthly = {
      selectedMonth,
      trendEnd,
      flow,
      category: selectedCategory,
      reviewList,
      scroll: window.scrollY,
      rootScroll: document.getElementById("root")?.scrollTop ?? 0,
    };
    flow = "all";
    source = "all";
    selectedCategory = null;
    reviewList = null;
    categorySheet.key = null;
    searchTime = "all";
    searchFrom = "";
    searchTo = "";
    searchCategory = "";
  }
  function restoreMonthly() {
    search = "";
    submittedSearch = "";
    minAmount = maxAmount = undefined;
    source = "all";
    cashFlowInclusion = "all";
    detailKey = null;
    if (savedMonthly) {
      const saved = savedMonthly;
      savedMonthly = null;
      selectedMonth = saved.selectedMonth;
      trendEnd = saved.trendEnd;
      flow = saved.flow;
      selectedCategory = saved.category;
      reviewList = saved.reviewList;
      void tick().then(() => {
        window.scrollTo({ top: saved.scroll, behavior: "instant" });
        document
          .getElementById("root")
          ?.scrollTo({ top: saved.rootScroll, behavior: "instant" });
      });
    }
  }
  function submitSearch(min?: number, max?: number) {
    const query = search.trim();
    if (!query && min == null && max == null) {
      clearSearch();
      return;
    }
    if (!searching) {
      saveMonthly();
      window.history.pushState(
        { ...window.history.state, activitySearch: { query } },
        "",
      );
    }
    minAmount = min;
    maxAmount = max;
    submittedSearch = query;
  }
  function clearSearch() {
    if (!searching) {
      search = "";
      return;
    }
    if (searching && window.history.state?.activitySearch)
      window.history.go(detailKey ? -2 : -1);
    restoreMonthly();
  }
  function changeSearch(event: Event) {
    search = (event.currentTarget as HTMLInputElement).value;
    if (!search.trim()) submitSearch(minAmount, maxAmount);
  }
  function animateDetailEnter(node: HTMLElement) {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const panel = node.querySelector<HTMLElement>("[data-detail-panel]");
    const backdrop = node.querySelector<HTMLElement>("[data-detail-backdrop]");
    if (!panel) return;

    panel.style.willChange = "transform";
    panel.style.transform = "translateX(100%)";
    if (backdrop) {
      backdrop.style.willChange = "opacity";
      backdrop.style.opacity = "0";
    }

    let raf1 = 0;
    let raf2 = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      panel.style.transition = "";
      panel.style.transform = "";
      panel.style.willChange = "";
      if (backdrop) {
        backdrop.style.transition = "";
        backdrop.style.opacity = "";
        backdrop.style.willChange = "";
      }
    };

    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target !== panel || event.propertyName !== "transform") return;
      clearTimeout(timer);
      panel.removeEventListener("transitionend", onTransitionEnd);
      cleanup();
    };

    // 等明細 DOM 完成首幀排版與圖層建立後再同步啟動滑入，避免 mount 耗時吃掉前段幀數。
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        const timing = "280ms cubic-bezier(0.32, 0.72, 0, 1)";
        panel.style.transition = `transform ${timing}`;
        panel.style.transform = "translateX(0)";
        if (backdrop) {
          backdrop.style.transition = `opacity ${timing}`;
          backdrop.style.opacity = "1";
        }
        panel.addEventListener("transitionend", onTransitionEnd);
        timer = setTimeout(() => {
          panel.removeEventListener("transitionend", onTransitionEnd);
          cleanup();
        }, 340);
      });
    });

    return {
      destroy() {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
        clearTimeout(timer);
        panel.removeEventListener("transitionend", onTransitionEnd);
      },
    };
  }
  /** 一般狀態不佔版面，只標示待入帳、逾期未入帳與已配對發票。 */
  function notableStatus(item: ActivityItem) {
    const label = activityStatusLabel(item);
    return ["已入帳", "已完成", "已開立"].includes(label) ? undefined : label;
  }
  /** 待入帳與已配對發票是正常狀態，只有逾期未入帳需要提醒。 */
  function statusTone(item: ActivityItem) {
    return item.status === "pending" && item.stalePending
      ? "font-medium text-amber-700"
      : "text-subtle";
  }
  /**
   * 拆出用來分辨帳戶的末碼，版面不足時只截斷名稱。
   * 支援「名稱 末四碼 1234」、「名稱 · 末四碼 1234」、「名稱 · 1234」與只有「末五碼 12345」。
   */
  function splitAccountName(value: string) {
    const match = value.match(
      /^(.*?)(?:(?:^| (?:· )?)末[四五]碼 | · )(\d{4,5})$/,
    );
    return match ? { name: match[1], suffix: match[2] } : { name: value };
  }
  /** 開啟明細時把焦點移入並限制在面板內，Esc 關閉後回到原本的活動列。 */
  function focusDetail(node: HTMLElement) {
    const previous = document.activeElement as HTMLElement | null;
    node.focus({ preventScroll: true });
    function onKeydown(event: KeyboardEvent) {
      // 上面還開著其他視窗時，交給該視窗處理。
      const dialogs = document.querySelectorAll("[role=dialog], dialog[open]");
      if (dialogs[dialogs.length - 1] !== node) return;
      if (event.key === "Escape") {
        // 底下的分類明細也監聽 Esc，一次只關一層。
        event.stopPropagation();
        // 備註編輯期間（輸入框存在時）不關閉，避免遺失草稿。
        if (!node.querySelector("textarea")) closeDetail();
        return;
      }
      if (event.key !== "Tab") return;
      const targets = [
        ...node.querySelectorAll<HTMLElement>(
          "button:not(:disabled), select:not(:disabled), input:not(:disabled), textarea, a[href]",
        ),
      ];
      const edge = event.shiftKey ? targets[0] : targets.at(-1);
      if (document.activeElement !== edge && document.activeElement !== node)
        return;
      event.preventDefault();
      (event.shiftKey ? targets.at(-1) : targets[0])?.focus();
    }
    window.addEventListener("keydown", onKeydown, true);
    return {
      destroy() {
        window.removeEventListener("keydown", onKeydown, true);
        previous?.focus({ preventScroll: true });
      },
    };
  }
  function closeDetail() {
    if (window.history.state?.activityDetail) window.history.back();
    else detailKey = null;
  }
  $effect(() => {
    if (searching && window.history.state?.activitySearch) {
      window.history.replaceState(
        {
          ...window.history.state,
          activitySearch: {
            query: submittedSearch,
            minAmount,
            maxAmount,
            cashFlowInclusion,
            flow,
            source,
            category: searchCategory,
            time: searchTime,
            month: selectedMonth,
            trendEnd,
            from: searchFrom,
            to: searchTo,
          },
        },
        "",
      );
    }
  });
  onMount(() => {
    const restoreHistory = () => {
      if (subpageOpen || window.location.hash !== "#/activity") return;
      const state = window.history.state;
      if (state?.activitySearch) {
        if (!searching && !savedMonthly) saveMonthly();
        flow = state.activitySearch.flow ?? "all";
        source = state.activitySearch.source ?? "all";
        searchCategory = state.activitySearch.category ?? "";
        selectedMonth = state.activitySearch.month ?? selectedMonth;
        trendEnd =
          state.activitySearch.trendEnd ??
          state.activitySearch.month ??
          trendEnd;
        searchTime = state.activitySearch.time ?? "all";
        searchFrom = state.activitySearch.from ?? "";
        searchTo = state.activitySearch.to ?? "";
        minAmount = state.activitySearch.minAmount;
        maxAmount = state.activitySearch.maxAmount;
        cashFlowInclusion = state.activitySearch.cashFlowInclusion ?? "all";
        search = state.activitySearch.query;
        submittedSearch = search;
        detailKey = state.activityDetail ?? null;
        categorySheet.key = state.categorySheet ?? null;
      } else {
        restoreMonthly();
        detailKey = state?.activityDetail ?? null;
        categorySheet.key = state?.categorySheet ?? null;
      }
    };
    restoreHistory();
    window.addEventListener("popstate", restoreHistory);
    return () => {
      window.removeEventListener("popstate", restoreHistory);
    };
  });
  const categorySheet = createCategorySheet({
    getSlices: (flow) => (flow === "income" ? incomeSlices : expenseSlices),
    chooseCategory,
    isCategorySelected: (flow, category) =>
      selectedCategory?.flow === flow && selectedCategory.category === category,
    getListElement: () => activityListEl,
  });
  let activityListEl = $state<HTMLElement>();
  const expenseCategory: unknown = window.history.state?.expenseCategory;
  let selectedCategory = $state<ActivityCategoryFilter | null>(
    entry === "expense" && typeof expenseCategory === "string"
      ? { flow: "expense", category: expenseCategory }
      : null,
  );
  let pending = $state<PendingCategoryUpdate | null>(null);
  let pendingCalculation = $state<PendingCalculationUpdate | null>(null);
  let mappingDialog = $state<{
    invoice: InvoiceSummaryRow;
    step: "candidates" | "confirm" | "actions";
    transactionId?: string;
    summaryPrefix?: string;
  } | null>(null);
  let mappingNotice = $state("");
  let detailKey = $state<string | null>(null);
  const fallbackCategories = [
    { id: "salary", label: "薪資" },
    { id: "transfer", label: "轉帳" },
    { id: "food", label: "餐飲" },
    { id: "transport", label: "交通" },
    { id: "shopping", label: "購物" },
    { id: "housing", label: "居住" },
    { id: "health", label: "醫療" },
    { id: "education", label: "教育" },
    { id: "entertainment", label: "娛樂" },
    { id: "investment", label: "投資" },
    { id: "insurance", label: "保險" },
    { id: "fee", label: "手續費" },
    { id: "tax", label: "稅務" },
    { id: "software", label: "軟體服務" },
    { id: "utilities", label: "生活繳費" },
    { id: "donation", label: "捐款" },
    { id: "other-income", label: "其他收入" },
    { id: "reward", label: "回饋" },
    { id: "other", label: "未分類" },
  ];
  const categoryOptions = $derived(
    categoryRows.data?.length ? categoryRows.data : fallbackCategories,
  );
  const activityDataStatus = $derived(
    getActivityDataStatus(
      searching
        ? [
            { label: "搜尋結果", isError: isFailedWithoutData(searchResults) },
            {
              label: "發票配對",
              isError: [invoiceMappings, invoiceRules].some(
                isFailedWithoutData,
              ),
            },
          ]
        : [
            {
              label: "銀行與信用卡",
              isError: isFailedWithoutData(bank),
            },
            {
              label: "發票",
              isError: isFailedWithoutData(invoices),
            },
            {
              label: "發票配對",
              isError: [invoiceMappings, invoiceRules, linkedTransactions].some(
                isFailedWithoutData,
              ),
            },
            {
              label: "投資活動",
              isError: isFailedWithoutData(trades),
            },
          ],
    ),
  );
  const monthlyLoading = $derived(
    !searching &&
      (bank.isPending ||
        invoices.isPending ||
        invoiceMappings.isPending ||
        invoiceRules.isPending ||
        linkedTransactions.isLoading ||
        trades.isPending),
  );
  const activitySummaryIncomplete = $derived(
    monthlyLoading || activityDataStatus.hasFailure,
  );
  const activityRetryPending = $derived(
    searchResults.isFetching ||
      bank.isFetching ||
      invoices.isFetching ||
      invoiceMappings.isFetching ||
      invoiceRules.isFetching ||
      linkedTransactions.isFetching ||
      trades.isFetching,
  );
  const categories = $derived(
    Object.fromEntries(
      categoryOptions.map((category) => [category.id, category.label]),
    ),
  );
  const rateValues = $derived(rateMap(rates.data));
  const bankAccounts = $derived(
    new Map((bankData?.accounts ?? []).map((account) => [account.id, account])),
  );
  function withAccountType(transaction: BankTransactionRow) {
    return {
      ...transaction,
      accountType:
        transaction.accountType ??
        bankAccounts.get(transaction.accountId)?.accountType,
    };
  }
  const activityBankTransactions = $derived(
    deduplicateBankTransactions(
      (bankData?.transactions ?? []).map(withAccountType),
    ),
  );
  // 補讀的區間外交易只供配對，不在此呈現也不計入。
  const linkedOnlyTransactions = $derived(
    searching ? [] : (linkedTransactions.data ?? []).map(withAccountType),
  );
  const linkedOnlyTransactionIds = $derived(
    new Set(linkedOnlyTransactions.map(({ id }) => id)),
  );
  const matchingBankTransactions = $derived([
    ...activityBankTransactions,
    ...linkedOnlyTransactions,
  ]);
  const invoiceMatches = $derived(
    matchInvoicesToTransactions(
      matchingBankTransactions,
      invoiceData ?? [],
      invoiceMappings.data ?? [],
      invoiceRules.data ?? [],
    ),
  );
  const rawItems = $derived(
    searching
      ? (searchResults.data?.pages.flatMap((page) => page.items) ?? [])
      : buildActivityItems(
          matchingBankTransactions,
          invoiceData ?? [],
          tradeData ?? [],
          bankAccounts,
          invoiceMatches,
        ).filter(
          (item) =>
            !item.transactionId ||
            !linkedOnlyTransactionIds.has(item.transactionId),
        ),
  );
  const detailItem = $derived(
    rawItems.find((item) => activityKey(item) === detailKey),
  );
  const detailInvoiceId = $derived(detailItem?.invoiceId ?? null);
  const detailInvoice = createQuery(() =>
    invoiceDetailQuery(() => api, detailInvoiceId),
  );
  const cashFlowMonths = $derived(
    recentMonthKeys(6, new Date(`${trendEnd}-15T12:00:00+08:00`)),
  );
  const monthlyCalculatedItems = $derived(
    rawItems.filter(
      (item) =>
        activityDateKey(item).startsWith(selectedMonth) &&
        (item.source === "bank" ||
          item.source === "card" ||
          item.source === "invoice"),
    ),
  );
  function missingRates(items: ActivityItem[]) {
    return [
      ...new Set(
        items
          .filter(
            (item) =>
              !item.excludedFromCalculation &&
              item.amount != null &&
              activityAmountTwd(item, rateValues) == null,
          )
          .map((item) => item.currency),
      ),
    ];
  }
  const missingMonthlyRates = $derived(missingRates(monthlyCalculatedItems));
  const excludedMonthlyCount = $derived(
    monthlyCalculatedItems.filter((item) => item.excludedFromCalculation)
      .length,
  );
  const unmatchedInvoices = $derived(
    monthlyCalculatedItems.filter(isCountedUnmatchedInvoice),
  );
  const incomeSlices = $derived(
    buildActivityCategorySlices(monthlyCalculatedItems, "income", rateValues),
  );
  const expenseSlices = $derived(
    buildActivityCategorySlices(monthlyCalculatedItems, "expense", rateValues),
  );
  const incomeTotal = $derived(
    activityFlowTotalTwd(monthlyCalculatedItems, "income", rateValues),
  );
  const expenseTotal = $derived(
    activityFlowTotalTwd(monthlyCalculatedItems, "expense", rateValues),
  );
  const selectedMonthLabel = $derived(
    selectedMonth.startsWith(initialSelectedMonth.slice(0, 4))
      ? `${Number(selectedMonth.slice(5))} 月`
      : `${selectedMonth.slice(0, 4)} 年 ${Number(selectedMonth.slice(5))} 月`,
  );
  const cashFlow = $derived(
    cashFlowMonths.map((month) => {
      const items = rawItems.filter(
        (item) =>
          activityDateKey(item).startsWith(month) &&
          (item.source === "bank" ||
            item.source === "card" ||
            item.source === "invoice"),
      );
      return {
        month,
        missingRates: missingRates(items),
        income: activityFlowTotalTwd(items, "income", rateValues),
        expense: activityFlowTotalTwd(items, "expense", rateValues),
      };
    }),
  );
  const filtered = $derived(
    filterActivities(rawItems, {
      month: searching ? "" : selectedMonth,
      from: searching ? searchDates.from : undefined,
      to: searching ? searchDates.to : undefined,
      categoryId: searching ? searchCategory : undefined,
      flow,
      source,
      search: submittedSearch,
      category: selectedCategory,
      // 月份明細預設隱藏不計入收支的活動，可用開關或月收支下方的「查看」列出；搜尋已由 API 篩選。
      cashFlowInclusion:
        reviewList === "excluded"
          ? "excluded"
          : searching || showExcluded
            ? "all"
            : "included",
      unmatchedInvoicesOnly: reviewList === "unmatchedInvoices",
    }),
  );
  const fillingSearchBatch = $derived(
    searching && !invalidSearchDates && searchResults.isFetching,
  );
  let searchSentinel = $state<HTMLDivElement>();
  $effect(() => {
    if (
      !searchSentinel ||
      !searching ||
      invalidSearchDates ||
      !searchResults.hasNextPage ||
      searchResults.isFetching ||
      searchResults.isError
    )
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        void searchResults.fetchNextPage();
      },
      { rootMargin: "0px 0px 240px 0px" },
    );
    observer.observe(searchSentinel);
    return () => observer.disconnect();
  });
  const hasProductMatches = $derived(
    filtered.some((item) => item.matchedInvoiceLines?.length),
  );
  const filteredGroups = $derived(groupActivitiesByDate(filtered));
  const mappingCandidates = $derived.by(() => {
    if (!mappingDialog) return [];
    const unavailableTransactionIds = new Set(
      Array.from(invoiceMatches.transactionToInvoice.entries())
        .filter(([, invoice]) => invoice.id !== mappingDialog!.invoice.id)
        .map(([transactionId]) => transactionId),
    );
    return invoiceTransactionCandidates(
      activityBankTransactions,
      mappingDialog.invoice,
      unavailableTransactionIds,
    );
  });
  const categoryMutation = createMutation(() => ({
    mutationFn: async (payload: {
      transactionId: string;
      categoryId: string;
      addRule: boolean;
      pattern: string;
      operator: "contains" | "equals";
    }) => {
      await api.put(
        `/api/classification/overrides/bank_transaction/${payload.transactionId}`,
        { categoryId: payload.categoryId },
      );
      if (payload.addRule)
        await api.post("/api/classification/rules", {
          categoryId: payload.categoryId,
          targetType: "bank_transaction",
          field: "any_text",
          operator: payload.operator,
          pattern: payload.pattern.trim(),
          priority: 200,
          description: "由活動頁建立",
        });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: queryKeys.bank });
      qc.invalidateQueries({ queryKey: queryKeys.classificationRules });
      pending = null;
    },
  }));
  const calculationMutation = createMutation(() => ({
    mutationFn: (payload: {
      transactionId: string;
      excludedFromCalculation: boolean;
    }) =>
      api.patch(
        `/api/bank/transactions/${encodeURIComponent(payload.transactionId)}/calculation`,
        { excludedFromCalculation: payload.excludedFromCalculation },
      ),
    onSuccess: (_result, payload) => {
      updateCalculationCache(
        payload.transactionId,
        payload.excludedFromCalculation,
      );
      qc.invalidateQueries({ queryKey: queryKeys.bank });
    },
  }));
  const calculationUpdateMutation = createMutation(() => ({
    mutationFn: async (payload: CalculationUpdateInput) => {
      await api.patch(
        `/api/bank/transactions/${encodeURIComponent(payload.transactionId)}/calculation`,
        { excludedFromCalculation: true },
      );

      if (payload.applyRule && payload.ruleId) {
        await api.put(
          `/api/classification/rules/${encodeURIComponent(payload.ruleId)}`,
          {
            categoryId: payload.categoryId,
            excludedFromCalculation: true,
          },
        );
        return;
      }

      if (payload.categoryId !== payload.originalCategoryId) {
        await api.put(
          `/api/classification/overrides/bank_transaction/${payload.transactionId}`,
          { categoryId: payload.categoryId },
        );
      }

      if (payload.applyRule) {
        await api.post("/api/classification/rules", {
          categoryId: payload.categoryId,
          targetType: "bank_transaction",
          field: "any_text",
          operator: payload.operator,
          pattern: payload.pattern.trim(),
          priority: 200,
          description: "由活動頁排除計算時建立",
          excludedFromCalculation: true,
        });
      }
    },
    onSuccess: (_result, payload) => {
      updateCalculationCache(payload.transactionId, true);
      qc.invalidateQueries({ queryKey: queryKeys.bank });
      if (payload.applyRule)
        qc.invalidateQueries({ queryKey: queryKeys.classificationRules });
      pendingCalculation = null;
    },
    onError: () => {
      qc.invalidateQueries({ queryKey: queryKeys.bank });
      qc.invalidateQueries({ queryKey: queryKeys.classificationRules });
    },
  }));
  const noteMutation = createMutation(() => ({
    mutationFn: (payload: { transactionId: string; note: string }) =>
      api.put(
        `/api/bank/transactions/${encodeURIComponent(payload.transactionId)}/note`,
        { note: payload.note },
      ),
    // 月份與搜尋快取都以 bank 開頭；等重新載入後才結束儲存，避免顯示舊備註。
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.bank }),
  }));
  // 手動記錄只能由 AI 助理新增；網頁提供刪除，讓記錯的項目不必回到對話修正。
  let manualDeleteConfirmKey = $state<string | null>(null);
  const manualDeleteMutation = createMutation(() => ({
    mutationFn: (transactionId: string) =>
      api.delete(
        `/api/manual-transactions/${encodeURIComponent(transactionId)}`,
      ),
    onSuccess: () => {
      manualDeleteConfirmKey = null;
      closeDetail();
      // 現金餘額隨記錄變動，資產與淨值也要重新載入。
      qc.invalidateQueries({ queryKey: queryKeys.summary });
      qc.invalidateQueries({ queryKey: queryKeys.netWorthHistory });
      qc.invalidateQueries({ queryKey: queryKeys.invoiceTransactionMappings });
      return qc.invalidateQueries({ queryKey: queryKeys.bank });
    },
  }));
  const invoiceCalculationMutation = createMutation(() => ({
    mutationFn: (payload: {
      invoiceId: string;
      excludedFromCalculation: boolean;
    }) =>
      api.patch(
        `/api/invoices/${encodeURIComponent(payload.invoiceId)}/calculation`,
        { excludedFromCalculation: payload.excludedFromCalculation },
      ),
    onSuccess: (_result, payload) => {
      const excludedFromCalculation = payload.excludedFromCalculation;
      const markInvoice = <T extends { id: string }>(invoice: T) =>
        invoice.id === payload.invoiceId
          ? { ...invoice, excludedFromCalculation }
          : invoice;
      qc.setQueriesData<InvoiceSummaryRow[]>(
        { queryKey: queryKeys.invoices },
        (current) =>
          Array.isArray(current) ? current.map(markInvoice) : current,
      );
      // 搜尋時明細讀的是搜尋快取；先同步，避免重新載入前或失敗時再送出相同設定。
      // 只改純發票活動，已配對的交易沿用交易自己的計算設定。
      qc.setQueriesData<InfiniteData<ActivitySearchPage>>(
        { queryKey: ["bank", "activity-search"] },
        (current) =>
          current && {
            ...current,
            pages: current.pages.map((page) => ({
              ...page,
              items: page.items.map((item) =>
                item.source === "invoice" &&
                item.invoiceId === payload.invoiceId
                  ? { ...item, excludedFromCalculation }
                  : item,
              ),
              invoices: page.invoices.map(markInvoice),
            })),
          },
      );
      qc.invalidateQueries({ queryKey: queryKeys.invoices });
      qc.invalidateQueries({ queryKey: ["bank", "activity-search"] });
    },
  }));
  const mappingMutation = createMutation(() => ({
    mutationFn: (payload: {
      invoiceId: string;
      transactionId: string;
      summaryPrefix?: string;
    }) =>
      api.put<InvoiceTransactionPreference>(
        `/api/activity/invoice-mappings/${encodeURIComponent(payload.invoiceId)}`,
        {
          transactionId: payload.transactionId,
          summaryPrefix: payload.summaryPrefix,
        },
      ),
    onSuccess: (preference, payload) => {
      updateMappingPreference(preference);
      if (payload.summaryPrefix)
        qc.invalidateQueries({ queryKey: queryKeys.invoiceMatchingRules });
      mappingDialog = null;
      closeDetail();
      showMappingNotice(
        payload.summaryPrefix
          ? "已完成配對並儲存配對規則"
          : "已完成配對，活動只顯示一筆",
      );
    },
  }));
  const separationMutation = createMutation(() => ({
    mutationFn: (invoiceId: string) =>
      api.delete<InvoiceTransactionPreference>(
        `/api/activity/invoice-mappings/${encodeURIComponent(invoiceId)}`,
      ),
    onSuccess: (preference) => {
      updateMappingPreference(preference);
      mappingDialog = null;
      closeDetail();
      showMappingNotice("已解除配對，兩筆活動將保持分開");
    },
  }));
  function openCategory(item: ActivityItem, categoryId: string) {
    if (item.transactionId && categoryId !== item.categoryId)
      pending = {
        item,
        categoryId,
        addRule: false,
        pattern: item.classificationPattern ?? item.title,
        operator: "contains",
      };
  }
  function chooseCategory(flow: "income" | "expense", category: string) {
    switchActivityView("list");
    if (
      selectedCategory?.flow === flow &&
      selectedCategory.category === category
    ) {
      clearCategoryFilter();
      return;
    }
    selectedCategory = { flow, category };
    chooseFlow(flow, false);
  }
  function clearCategoryFilter() {
    chooseFlow("all");
  }
  function chooseFlow(nextFlow: ActivityFlowFilter, clearCategory = true) {
    flow = nextFlow;
    reviewList = null;
    if (clearCategory) selectedCategory = null;
  }
  function switchActivityView(view: "list" | "analysis") {
    activityView = view;
    // 由長列表中段切換時，讓新頁籤從摘要下方開始閱讀。
    monthlySummary?.scrollIntoView({ block: "nearest" });
  }
  function showReviewList(list: ReviewList) {
    activityView = "list";
    chooseFlow("all");
    reviewList = list;
    void tick().then(() =>
      activityListEl?.scrollIntoView({ behavior: "smooth", block: "start" }),
    );
  }
  function chooseChartFlow(nextFlow: Exclude<ActivityFlowFilter, "all">) {
    chooseFlow(flow === nextFlow && !selectedCategory ? "all" : nextFlow);
    switchActivityView("list");
  }
  function chooseMonth(month: string) {
    if (month === initialSelectedMonth) {
      trendEnd = month;
    } else if (month < activityRange.from || month > trendEnd) {
      if (month === shiftMonth(activityRange.from, -1)) {
        trendEnd = shiftMonth(trendEnd, -1);
      } else if (month === shiftMonth(trendEnd, 1)) {
        trendEnd = month;
      } else {
        // 跳到較遠的月份時盡量放在第三格，兩端以可選月份為界。
        const centered = shiftMonth(month, 3);
        const earliestEnd = `${firstYear}-06`;
        const end = centered < earliestEnd ? earliestEnd : centered;
        trendEnd = end > initialSelectedMonth ? initialSelectedMonth : end;
      }
    }
    selectedMonth = month;
    // 換月保留收支篩選；分類只屬於原月份，連同它帶入的收支一起清除。
    chooseFlow(selectedCategory ? "all" : flow);
  }
  function retryActivityData() {
    if (searching && searchResults.isError) void searchResults.refetch();
    if (bank.isError) void bank.refetch();
    if (invoices.isError) void invoices.refetch();
    if (invoiceMappings.isError) void invoiceMappings.refetch();
    if (invoiceRules.isError) void invoiceRules.refetch();
    if (linkedTransactions.isError) void linkedTransactions.refetch();
    if (trades.isError) void trades.refetch();
  }
  function sourceLabel(item: ActivityItem) {
    const label = {
      bank: "銀行",
      card: "信用卡",
      investment: "投資",
      invoice: "發票",
    }[item.source];
    return item.source !== "invoice" && item.invoiceId
      ? `${label}＋發票`
      : label;
  }
  function activityKey(item: ActivityItem) {
    return `${item.source}-${item.id}`;
  }
  function openDetail(item: ActivityItem) {
    manualDeleteConfirmKey = null;
    manualDeleteMutation.reset();
    detailKey = activityKey(item);
    // 明細有自己的 history entry，返回鍵與 iOS 主畫面 App 的系統右滑都會經 popstate 關閉；
    // 不要再加自訂右滑，否則兩種手勢會同時拖動畫面。
    window.history.pushState(
      { ...window.history.state, activityDetail: detailKey },
      "",
    );
  }
  function transactionForItem(item: ActivityItem) {
    return activityBankTransactions.find(
      (transaction) => transaction.id === item.transactionId,
    );
  }
  function openExclusionRule(item: ActivityItem) {
    if (!item.transactionId) return;
    pendingCalculation = {
      item,
      categoryId: item.categoryId ?? "other",
      applyRule: true,
      pattern: item.classificationPattern ?? item.title,
      operator: "contains",
    };
  }
  function toggleCalculation(item: ActivityItem) {
    if (item.source === "invoice" && item.invoiceId) {
      // 純發票沒有分類與規則可調整，直接切換是否計入。
      invoiceCalculationMutation.mutate({
        invoiceId: item.invoiceId,
        excludedFromCalculation: !item.excludedFromCalculation,
      });
      return;
    }
    if (!item.transactionId) return;
    if (!item.excludedFromCalculation && !item.stalePending) {
      pendingCalculation = {
        item,
        categoryId: item.categoryId ?? "other",
        applyRule: false,
        pattern: item.classificationPattern ?? item.title,
        operator: "contains",
      };
      return;
    }
    calculationMutation.mutate({
      transactionId: item.transactionId,
      excludedFromCalculation: !item.excludedFromCalculation,
    });
  }
  function handleCalculationChange(item: ActivityItem, event: Event) {
    (event.currentTarget as HTMLInputElement).checked = Boolean(
      item.excludedFromCalculation,
    );
    toggleCalculation(item);
  }
  function updateCalculationCache(
    transactionId: string,
    excludedFromCalculation: boolean,
  ) {
    const markTransaction = <T extends { id: string }>(transaction: T) =>
      transaction.id === transactionId
        ? { ...transaction, excludedFromCalculation }
        : transaction;
    qc.setQueriesData<BankData>({ queryKey: ["bank", "range"] }, (current) =>
      current && Array.isArray(current.transactions)
        ? {
            ...current,
            transactions: current.transactions.map(markTransaction),
          }
        : current,
    );
    qc.setQueriesData<InfiniteData<ActivitySearchPage>>(
      { queryKey: ["bank", "activity-search"] },
      (current) =>
        current && {
          ...current,
          pages: current.pages.map((page) => ({
            ...page,
            items: page.items.map((item) =>
              item.transactionId === transactionId
                ? { ...item, excludedFromCalculation }
                : item,
            ),
            bank: {
              ...page.bank,
              transactions: page.bank.transactions.map(markTransaction),
            },
          })),
        },
    );
  }
  function updateMappingPreference(preference: InvoiceTransactionPreference) {
    qc.setQueriesData<InvoiceTransactionPreference[]>(
      { queryKey: queryKeys.invoiceTransactionMappings },
      (current = []) => [
        preference,
        ...current.filter((row) => row.invoiceId !== preference.invoiceId),
      ],
    );
    qc.invalidateQueries({ queryKey: queryKeys.invoiceTransactionMappings });
    qc.invalidateQueries({ queryKey: queryKeys.bank });
  }
  function showMappingNotice(message: string) {
    mappingNotice = message;
    window.setTimeout(() => {
      if (mappingNotice === message) mappingNotice = "";
    }, 3500);
  }
  function invoiceForItem(item: ActivityItem) {
    return (invoiceData ?? []).find((invoice) => invoice.id === item.invoiceId);
  }
  function openMapping(item: ActivityItem) {
    const invoice = invoiceForItem(item);
    if (!invoice) return;
    mappingDialog = {
      invoice,
      step: item.transactionId ? "actions" : "candidates",
      transactionId: item.transactionId,
    };
  }
  function chooseMappingTransaction(transactionId: string) {
    if (!mappingDialog) return;
    mappingDialog.transactionId = transactionId;
    mappingDialog.summaryPrefix = undefined;
  }
  function selectedMappingTransaction(): BankTransactionRow | undefined {
    if (!mappingDialog?.transactionId) return undefined;
    return activityBankTransactions.find(
      (transaction) => transaction.id === mappingDialog?.transactionId,
    );
  }
  function mappingMerchant(transaction: BankTransactionRow) {
    return transaction.counterparty ?? transaction.description ?? "銀行交易";
  }
  function mappingAccount(transaction: BankTransactionRow) {
    return (
      transaction.institutionName ??
      transaction.accountName ??
      bankAccounts.get(transaction.accountId)?.institutionName ??
      "銀行／信用卡"
    );
  }
  function mappingDifference(
    invoice: InvoiceSummaryRow,
    transaction: BankTransactionRow,
  ) {
    return Math.abs(invoice.amount - Math.abs(transaction.amount));
  }
  function itemMappingDifference(item: ActivityItem) {
    if (item.invoiceAmount == null || item.amount == null) return 0;
    return Math.abs(item.invoiceAmount - Math.abs(item.amount));
  }
  function countMatches(update: {
    pattern: string;
    operator: "contains" | "equals";
  }) {
    const pattern = update.pattern.trim().toLowerCase();
    if (!pattern) return 0;
    return activityBankTransactions.filter((t) =>
      update.operator === "equals"
        ? `${t.description ?? ""} ${t.counterparty ?? ""} ${t.sourceId}`
            .trim()
            .toLowerCase() === pattern
        : `${t.description ?? ""} ${t.counterparty ?? ""} ${t.sourceId}`
            .toLowerCase()
            .includes(pattern),
    ).length;
  }
</script>

{#snippet invoiceLineMatches(item: ActivityItem)}
  <div class="col-span-2 grid gap-2 pr-5">
    {#each item.matchedInvoiceLines ?? [] as line}
      <div
        class="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-0.5"
      >
        <span class="break-words text-sm font-semibold">
          <SearchHighlight text={line.description} query={submittedSearch} />
        </span>
        <span class="whitespace-nowrap text-base font-semibold tabular-nums">
          {formatCurrency(line.amount)}
        </span>
        {#if line.quantity != null}
          <span class="text-xs text-subtle"
            >{line.quantity} 件{#if line.quantity > 1 && line.unitPrice != null && line.quantity * line.unitPrice === line.amount}
              × {formatCurrency(line.unitPrice)}{/if}</span
          >
        {/if}
      </div>
    {/each}
  </div>
{/snippet}

{#snippet listFilters()}
  <div class="flex items-center justify-between gap-3 pb-2">
    <div
      role="group"
      aria-label="收支篩選"
      class="grid h-11 min-w-0 flex-1 grid-cols-3 rounded-md bg-muted p-1 text-muted-foreground md:max-w-64"
    >
      {#each [{ key: "all", label: "全部" }, { key: "expense", label: "支出" }, { key: "income", label: "收入" }] as const as option (option.key)}
        {@const active = flow === option.key && !reviewList}
        <button
          type="button"
          aria-pressed={active}
          class={`rounded-sm px-2 text-sm font-medium transition focus-visible:outline-2 focus-visible:outline-steel ${active ? "bg-background text-foreground shadow-xs" : "hover:text-foreground"}`}
          onclick={() => {
            chooseFlow(option.key);
            switchActivityView("list");
          }}>{option.label}</button
        >
      {/each}
    </div>
    <div class="flex shrink-0 items-center gap-2 text-caption text-subtle">
      <span aria-hidden="true">顯示不計入</span>
      <Switch
        aria-label="顯示不計入收支的活動"
        bind:checked={() => showExcluded, setShowExcluded}
      />
    </div>
  </div>
{/snippet}

{#snippet dateHeading(dateKey: string, count: number)}
  {@const [date, weekday] = formatActivityDateGroup(dateKey).split("・")}
  <div class="flex items-center justify-between pb-2 text-caption">
    <h3>
      <span class="font-semibold"
        >{searching ? `${dateKey.slice(0, 4)} 年 ` : ""}{date}</span
      >
      {#if weekday}<span class="text-subtle">{weekday}</span>{/if}
    </h3>
    <span class="text-subtle">{count} 筆</span>
  </div>
{/snippet}

<div class="grid min-w-0 max-w-full grid-cols-1 gap-3 pt-3 md:gap-5 md:pt-2">
  <div class="flex min-w-0 gap-2">
    <form
      id="activity-search"
      data-block-auto-reload={search.trim() || searching ? "" : undefined}
      class="min-w-0 flex-1"
      role="search"
      onsubmit={(event) => {
        event.preventDefault();
        submitSearch(minAmount, maxAmount);
      }}
    >
      <div class="relative min-w-0 flex-1">
        <Search
          class="pointer-events-none absolute left-3 top-1/2 z-10 size-4 -translate-y-1/2 text-subtle"
        />
        <Input
          type="search"
          aria-label="搜尋所有活動"
          placeholder={isDesktop.current
            ? "搜尋交易、商家或發票品項"
            : "搜尋商家或品項"}
          class="h-12 pl-10 pr-12 [&::-webkit-search-cancel-button]:appearance-none"
          value={search}
          oninput={changeSearch}
          oncompositionend={changeSearch}
          maxlength={200}
        />
        {#if search || searching}<button
            type="button"
            aria-label="清空搜尋，返回月報"
            class="absolute right-0 top-0 flex size-12 items-center justify-center text-subtle"
            onclick={clearSearch}><X class="size-5" /></button
          >{/if}
      </div>
    </form>
    <ActivityAmountFilter {minAmount} {maxAmount} apply={submitSearch} />
    <Button
      form="activity-search"
      type="submit"
      class={search.trim() ? "h-12" : "hidden h-12 md:inline-flex"}>搜尋</Button
    >
  </div>
  {#if searching}
    <section class="grid min-w-0 gap-3" aria-label="活動搜尋">
      <h2 class="break-words text-xl font-semibold">
        {submittedSearch ? `搜尋「${submittedSearch}」` : "搜尋結果"}
      </h2>
      <ActivitySearchFilters
        month={selectedMonth}
        bind:time={searchTime}
        bind:from={searchFrom}
        bind:to={searchTo}
        bind:source
        bind:flow
        bind:category={searchCategory}
        bind:cashFlowInclusion
        {amountLabel}
        clearAmount={() => submitSearch()}
        categories={categoryOptions}
      />
      {#if invalidSearchDates}<p role="alert" class="text-sm text-coral">
          開始日期不得晚於結束日期。
        </p>{/if}
      {#if fillingSearchBatch}<p role="status" class="text-sm text-subtle">
          搜尋活動中…
        </p>{/if}
    </section>
  {/if}
  {#if !searching && !monthlyLoading && missingMonthlyRates.length > 0}
    <p role="status" class="text-sm text-coral">
      缺少 {missingMonthlyRates.join("、")} 匯率，月份總額與分類圖表尚未包含這些外幣交易。
      <button type="button" class="underline" onclick={() => rates.refetch()}
        >重試匯率</button
      >
    </p>
  {/if}
  {#if !searching && bounds.isError}
    <p role="status" class="text-sm text-coral">
      無法取得最早活動月份。<button
        class="underline"
        onclick={() => bounds.refetch()}>重試</button
      >
    </p>
  {/if}
  {#if activityDataStatus.hasFailure}
    <div
      class="flex flex-col gap-3 rounded-xl border border-coral/25 bg-coral/5 px-4 py-3 text-sm text-ink sm:flex-row sm:items-center sm:justify-between"
      role="alert"
    >
      <div class="min-w-0">
        <p class="font-semibold text-coral">部分資料載入失敗</p>
        <p class="mt-1 text-caption text-subtle">
          {activityDataStatus.failedLabels.join(
            "、",
          )}目前無法取得；以下仍顯示已成功載入的資料。
        </p>
      </div>
      <Button
        class="h-11 shrink-0"
        variant="outline"
        disabled={activityRetryPending}
        onclick={retryActivityData}
        >{activityRetryPending ? "重試中…" : "重試活動資料"}</Button
      >
    </div>
  {/if}
  {#if !searching}
    <section
      bind:this={monthlySummary}
      class="min-w-0 scroll-mt-[calc(4.5rem+1px+env(safe-area-inset-top))] md:scroll-mt-28 xl:scroll-mt-4"
      aria-label={`${selectedMonthLabel}收支`}
    >
      <div class="flex items-center justify-center gap-1 md:justify-between">
        <div class="hidden md:block">
          <h2 class="font-semibold">每月收支</h2>
          <p class="mt-1 text-caption text-subtle">
            銀行與信用卡活動，含未配對發票，不計入已排除活動
          </p>
        </div>
        <ActivityMonthPicker
          {firstYear}
          currentMonth={initialSelectedMonth}
          {selectedMonth}
          desktop={isDesktop.current}
          onSelect={chooseMonth}
        />
      </div>
      {#if activityDataStatus.hasFailure}<p class="text-caption text-coral">
          資料尚未完整載入
        </p>{/if}
      <div class="mt-3 flex flex-wrap gap-x-3 gap-y-2 md:mt-5 md:gap-6">
        <div class="flex-auto md:flex-1">
          <p class="text-sm font-medium text-ink">收入</p>
          <p
            class="mt-1 whitespace-nowrap text-sm font-semibold sm:text-lg tracking-tight text-moss tabular-nums md:text-2xl"
          >
            {activitySummaryIncomplete
              ? "—"
              : `${flowAmountSign("income", incomeTotal)}${formatCurrency(Math.abs(incomeTotal))}`}
          </p>
        </div>
        <div class="flex-auto md:flex-1">
          <p class="text-sm font-medium text-ink">支出</p>
          <p
            class="mt-1 whitespace-nowrap text-sm font-semibold sm:text-lg tracking-tight text-coral tabular-nums md:text-2xl"
          >
            {activitySummaryIncomplete
              ? "—"
              : `${flowAmountSign("expense", expenseTotal)}${formatCurrency(Math.abs(expenseTotal))}`}
          </p>
        </div>
        <div class="flex-auto md:flex-1">
          <p class="text-sm font-medium text-ink">淨流入</p>
          <p
            class={`mt-1 whitespace-nowrap text-sm font-semibold sm:text-lg tracking-tight tabular-nums md:text-2xl ${incomeTotal >= expenseTotal ? "text-moss" : "text-coral"}`}
          >
            {activitySummaryIncomplete
              ? "—"
              : formatCurrency(incomeTotal - expenseTotal)}
          </p>
        </div>
      </div>
      {#if (!activitySummaryIncomplete && unmatchedInvoices.length > 0) || (!monthlyLoading && excludedMonthlyCount > 0)}<div
          class="mt-4 grid gap-1 border-t border-ink/8 pt-3 text-caption text-subtle"
        >
          {#if !activitySummaryIncomplete && unmatchedInvoices.length > 0}<div
              class="flex min-w-0 items-center justify-between gap-3"
            >
              <p class="min-w-0">
                支出含 {unmatchedInvoices.length} 筆未配對發票，共 {formatCurrency(
                  activityFlowTotalTwd(
                    unmatchedInvoices,
                    "expense",
                    rateValues,
                  ),
                )}
              </p>
              <button
                class="min-h-8 shrink-0 px-2 font-semibold text-steel"
                aria-label="查看未配對發票"
                aria-pressed={reviewList === "unmatchedInvoices"}
                onclick={() => showReviewList("unmatchedInvoices")}>查看</button
              >
            </div>{/if}
          {#if excludedMonthlyCount > 0}<div
              class="flex min-w-0 items-center justify-between gap-3"
            >
              <p class="min-w-0">
                另有 {excludedMonthlyCount} 筆不計入收支<span
                  class="hidden md:inline">（如互轉、繳卡費、證券交割）</span
                >
              </p>
              <button
                class="min-h-8 shrink-0 px-2 font-semibold text-steel"
                aria-label="查看不計入收支的活動"
                aria-pressed={reviewList === "excluded"}
                onclick={() => showReviewList("excluded")}>查看</button
              >
            </div>{/if}
        </div>{/if}
    </section>

    <div
      class="sticky top-[calc(4.5rem+1px+env(safe-area-inset-top))] z-15 grid gap-2 bg-paper md:top-[calc(5.75rem+1px+env(safe-area-inset-top))] xl:top-0"
    >
      <div class="flex h-11 justify-between border-b border-ink/10">
        <TabsList
          aria-label="活動檢視"
          class="grid h-11 grid-cols-[5.5rem_5.5rem] rounded-none bg-transparent p-0 md:grid-cols-[6.5rem_6.5rem]"
        >
          <TabsTrigger
            active={activityView === "list"}
            class="h-11 rounded-none bg-transparent shadow-none aria-selected:border-b-2 aria-selected:border-steel aria-selected:font-semibold aria-selected:text-steel"
            onclick={() => switchActivityView("list")}>明細</TabsTrigger
          >
          <TabsTrigger
            active={activityView === "analysis"}
            class="h-11 rounded-none bg-transparent shadow-none aria-selected:border-b-2 aria-selected:border-steel aria-selected:font-semibold aria-selected:text-steel"
            onclick={() => switchActivityView("analysis")}>分析</TabsTrigger
          >
        </TabsList>
        <!-- 定期支出不分月份且另開子頁，因此是連結而非第三個檢視分頁。 -->
        <button
          type="button"
          class="inline-flex h-11 items-center gap-1.5 text-sm font-semibold text-steel hover:underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-steel"
          onclick={openRecurring}
          ><Repeat2 class="size-4" />定期支出<ChevronRight
            class="size-4"
          /></button
        >
      </div>
      {#if activityView === "list"}{@render listFilters()}{/if}
    </div>
  {/if}
  {#if monthlyLoading}
    <EmptyState title="載入活動中" body="正在整理銀行、投資與發票資料。" />
  {:else}
    <section
      class="min-w-0 max-w-full scroll-mt-[calc(11.5rem+env(safe-area-inset-top))] overflow-hidden md:scroll-mt-[calc(13rem+env(safe-area-inset-top))] xl:scroll-mt-28"
      hidden={!searching && activityView === "analysis"}
      aria-label="活動列表"
      bind:this={activityListEl}
    >
      <header class="grid min-w-0 gap-3 pb-3 empty:pb-0 md:pb-4">
        {#if searching}
          <h2 class="text-base font-semibold">已載入 {filtered.length} 筆</h2>
        {:else if reviewList}
          <h2 class="font-semibold">
            {selectedMonthLabel} · {reviewList === "excluded"
              ? "不計入"
              : "未配對發票"}
          </h2>
        {/if}
        {#if selectedCategory}<div
            class="flex items-center justify-between border-y border-ink/8 py-2 text-sm"
          >
            <span
              ><strong>{selectedCategory.category}</strong> · {selectedCategory.flow ===
              "income"
                ? "收入"
                : "支出"}</span
            ><button
              class="min-h-8 px-2 text-caption font-semibold text-steel"
              onclick={clearCategoryFilter}>清除分類</button
            >
          </div>{/if}
        {#if reviewList}<div
            class="flex items-center justify-between border-y border-ink/8 py-2 text-sm"
          >
            <span
              >{reviewList === "excluded"
                ? "只顯示不計入收支的活動"
                : "只顯示計入支出的未配對發票"}</span
            ><button
              class="min-h-8 px-2 text-caption font-semibold text-steel"
              onclick={() => (reviewList = null)}>清除</button
            >
          </div>{/if}
        {#if calculationMutation.isError}<p
            class="text-sm font-medium text-coral"
          >
            無法更新計算設定，請稍後再試。
          </p>{/if}
      </header>
      <div class="min-w-0">
        {#if !isDesktop.current || hasProductMatches}
          <div class="min-w-0">
            {#if filteredGroups.length === 0}<p
                class="p-8 text-center text-sm text-subtle"
              >
                {searching && invalidSearchDates
                  ? "請調整搜尋日期。"
                  : fillingSearchBatch
                    ? "搜尋活動中…"
                    : activityDataStatus.hasFailure
                      ? "部分資料目前無法顯示，請重試後再查看。"
                      : "沒有符合條件的活動。"}
              </p>{:else}
              {#each filteredGroups as group (group.dateKey)}<div class="pb-7">
                  {@render dateHeading(group.dateKey, group.items.length)}
                  <div class="divide-y divide-ink/8 border-t border-ink/20">
                    {#each group.items as item (item.source + "-" + item.id)}{@const amount =
                        activityDisplayAmount(item)}{@const time =
                        formatActivityTime(item)}{@const account =
                        splitAccountName(item.accountName ?? "")}
                      <button
                        aria-label={item.matchedInvoiceLines?.length
                          ? undefined
                          : `查看 ${item.title} 活動詳情`}
                        class={`grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 py-3.5 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-steel transition hover:bg-ink/3 ${item.excludedFromCalculation ? "bg-ink/[0.025]" : ""}`}
                        onclick={() => openDetail(item)}
                      >
                        {#if item.matchedInvoiceLines?.length}
                          {@render invoiceLineMatches(item)}
                        {/if}
                        <div class="min-w-0">
                          <p
                            class={item.matchedInvoiceLines?.length
                              ? "truncate text-caption text-subtle"
                              : "truncate text-sm font-semibold"}
                          >
                            <SearchHighlight
                              text={item.title}
                              query={submittedSearch}
                            />
                          </p>
                          {#if searching && item.searchText
                              ?.toLowerCase()
                              .includes(submittedSearch.toLowerCase()) && !item.title
                              .toLowerCase()
                              .includes(submittedSearch.toLowerCase())}
                            <p class="mt-1 truncate text-caption text-subtle">
                              <SearchHighlight
                                text={item.searchText}
                                query={submittedSearch}
                              />
                            </p>
                          {/if}
                          {#if item.note}<p
                              class="mt-1 flex min-w-0 items-center gap-1 text-caption text-subtle"
                            >
                              <StickyNote
                                aria-label="備註"
                                class="size-3.5 shrink-0"
                              /><span class="truncate"
                                ><SearchHighlight
                                  text={item.note}
                                  query={submittedSearch}
                                /></span
                              >
                            </p>{/if}
                          <div
                            class="mt-1 flex min-w-0 items-center gap-2 text-xs font-medium tabular-nums text-subtle"
                          >
                            {#if time}<span class="shrink-0 font-normal"
                                >{time}</span
                              >{/if}
                            {#if item.category}<CategoryBadge
                                plain
                                label={item.category}
                                categoryId={item.categoryId}
                                ai={item.classificationSource === "ai"}
                                class="shrink-0"
                              />{/if}
                            <span class="flex min-w-0 gap-1 font-normal">
                              <span class="truncate"
                                >{item.institutionName ??
                                  sourceLabel(item)}{item.accountName &&
                                !account.suffix
                                  ? ` · ${item.accountName}`
                                  : ""}</span
                              >
                              {#if account.suffix}<span class="shrink-0"
                                  >· {account.suffix}</span
                                >{/if}
                            </span>
                          </div>
                        </div>
                        <div class="flex shrink-0 items-center gap-1.5">
                          <div class="max-w-[40vw] text-right">
                            <p
                              class={item.matchedInvoiceLines?.length
                                ? "flex flex-wrap justify-end gap-x-1 text-caption text-subtle tabular-nums"
                                : `truncate text-sm font-semibold tabular-nums ${item.excludedFromCalculation ? "text-subtle line-through" : (amount ?? 0) < 0 ? "text-coral" : item.source !== "invoice" ? "text-moss" : ""}`}
                            >
                              {#if item.matchedInvoiceLines?.length}<span
                                  >活動總額</span
                                >{/if}
                              <ActivityAmount
                                {item}
                                rates={rateValues}
                                exchangeRates={rates.data}
                              />
                            </p>
                            {#if notableStatus(item)}<p
                                class={`mt-1 text-xs ${statusTone(item)}`}
                              >
                                {notableStatus(item)}
                              </p>{/if}
                          </div>
                          <ChevronRight class="size-4 text-subtle" />
                        </div>
                      </button>{/each}
                  </div>
                </div>{/each}{/if}
          </div>
        {:else}
          <div class="@container overflow-x-auto">
            {#if filteredGroups.length === 0}<p
                class="p-8 text-center text-sm text-subtle"
              >
                {searching && invalidSearchDates
                  ? "請調整搜尋日期。"
                  : fillingSearchBatch
                    ? "搜尋活動中…"
                    : activityDataStatus.hasFailure
                      ? "部分資料目前無法顯示，請重試後再查看。"
                      : "沒有符合條件的活動。"}
              </p>{:else}
              {#each filteredGroups as group (group.dateKey)}<div class="pb-7">
                  {@render dateHeading(group.dateKey, group.items.length)}
                  <div class="border-t border-ink/20">
                    <table class="w-full table-fixed text-left text-sm">
                      <colgroup
                        ><col class="w-14" /><col /><col
                          class="w-[min(18cqw,9.5rem)]"
                        /><col class="w-[26cqw] @4xl:w-[30cqw]" /><col
                          class="w-40 @4xl:w-56"
                        /></colgroup
                      >
                      <tbody class="divide-y divide-ink/8"
                        >{#each group.items as item (item.source + "-" + item.id)}{@const amount =
                            activityDisplayAmount(item)}{@const time =
                            formatActivityTime(item)}<tr
                            aria-label={`查看 ${item.title} 活動詳情`}
                            class={`cursor-pointer transition hover:bg-ink/3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-steel ${item.excludedFromCalculation ? "bg-ink/[0.025]" : ""}`}
                            onclick={() => openDetail(item)}
                            onkeydown={(event) => {
                              if (event.key === "Enter" || event.key === " ") {
                                event.preventDefault();
                                openDetail(item);
                              }
                            }}
                            role="button"
                            tabindex="0"
                            ><td
                              class="py-3.5 text-caption tabular-nums text-subtle"
                              >{time ?? ""}</td
                            ><td class="min-w-0 py-3.5 pr-4"
                              ><p
                                class="truncate font-semibold"
                                title={item.title}
                              >
                                <SearchHighlight
                                  text={item.title}
                                  query={submittedSearch}
                                />
                              </p>
                              {#if item.note}<p
                                  class="mt-0.5 flex min-w-0 items-center gap-1 text-caption text-subtle"
                                >
                                  <StickyNote
                                    aria-label="備註"
                                    class="size-3.5 shrink-0"
                                  /><span class="truncate"
                                    ><SearchHighlight
                                      text={item.note}
                                      query={submittedSearch}
                                    /></span
                                  >
                                </p>{/if}
                              {#if searching && item.searchText
                                  ?.toLowerCase()
                                  .includes(submittedSearch.toLowerCase()) && !item.title
                                  .toLowerCase()
                                  .includes(submittedSearch.toLowerCase())}
                                <p
                                  class="mt-1 truncate text-caption text-subtle"
                                >
                                  <SearchHighlight
                                    text={item.searchText}
                                    query={submittedSearch}
                                  />
                                </p>
                              {/if}
                              {#if item.transactionId && item.invoiceId && itemMappingDifference(item) > 0}<Badge
                                  variant="secondary"
                                  class="mt-1 bg-amber-50 text-amber-800"
                                  >差額 {formatCurrency(
                                    itemMappingDifference(item),
                                  )}</Badge
                                >{/if}</td
                            ><td class="px-4 py-3.5"
                              ><CategoryBadge
                                plain
                                label={item.category}
                                categoryId={item.categoryId}
                                ai={item.classificationSource === "ai"}
                                class="flex text-caption"
                              /></td
                            ><td class="px-4 py-3.5"
                              ><div
                                class="min-w-0"
                                title={[item.institutionName, item.accountName]
                                  .filter(Boolean)
                                  .join(" · ")}
                              >
                                <p class="truncate">
                                  {item.institutionName ?? sourceLabel(item)}
                                </p>
                                {#if item.accountName}{@const account =
                                    splitAccountName(item.accountName)}
                                  <p
                                    class="mt-0.5 flex min-w-0 gap-1.5 text-caption text-subtle"
                                  >
                                    {#if account.name}<span class="truncate"
                                        >{account.name}</span
                                      >{/if}{#if account.suffix}<span
                                        class="shrink-0 tabular-nums"
                                        >{account.suffix}</span
                                      >{/if}
                                  </p>{/if}
                              </div></td
                            ><td class="py-3.5 pl-4"
                              ><div class="flex items-center justify-end gap-2">
                                <div class="min-w-0 text-right">
                                  <p
                                    class={`whitespace-nowrap font-semibold tabular-nums ${item.excludedFromCalculation ? "text-subtle line-through" : (amount ?? 0) < 0 ? "text-coral" : item.source !== "invoice" ? "text-moss" : ""}`}
                                  >
                                    <ActivityAmount
                                      {item}
                                      rates={rateValues}
                                      exchangeRates={rates.data}
                                      status={notableStatus(item) ?? null}
                                      statusClass={statusTone(item)}
                                    />
                                  </p>
                                </div>
                                <ChevronRight
                                  class="size-4 shrink-0 text-subtle"
                                />
                              </div></td
                            ></tr
                          >{/each}</tbody
                      >
                    </table>
                  </div>
                </div>{/each}{/if}
          </div>
        {/if}
      </div>
    </section>
    {#if !searching && activityView === "analysis"}
      <aside aria-label="收支分析" class="isolate grid min-w-0 gap-5">
        <CashFlowTrend
          points={cashFlow}
          {selectedMonth}
          {firstYear}
          currentMonth={initialSelectedMonth}
          onSelect={chooseMonth}
          dataIncomplete={activitySummaryIncomplete}
        />
        <div class="grid min-w-0 gap-6 md:grid-cols-2 md:gap-10">
          {#each analysisFlows as kind (kind)}
            <ActivityCategoryChart
              flow={kind}
              slices={kind === "expense" ? expenseSlices : incomeSlices}
              total={kind === "expense" ? expenseTotal : incomeTotal}
              selectedCategory={selectedCategory?.flow === kind
                ? selectedCategory.category
                : undefined}
              flowSelected={flow === kind && !selectedCategory}
              dataIncomplete={activitySummaryIncomplete}
              onSelect={(category) =>
                categorySheet.handleCategorySelect(kind, category)}
              onSelectFlow={() => chooseChartFlow(kind)}
            />
          {/each}
        </div>
        <p class="text-caption text-subtle">
          未配對發票列為支出，已配對發票不重複計算
        </p>
      </aside>
    {/if}
    {#if searching && searchResults.hasNextPage && !invalidSearchDates}
      <div
        bind:this={searchSentinel}
        data-testid="search-load-more"
        class="flex min-h-11 justify-center items-center"
      >
        {#if searchResults.isError}
          <Button
            variant="outline"
            class="h-11"
            disabled={searchResults.isFetching}
            onclick={() => searchResults.fetchNextPage()}>重試載入更多</Button
          >
        {:else}
          <p role="status" class="text-sm text-subtle">
            {searchResults.isFetching ? "載入中…" : "往下捲動載入更多"}
          </p>
        {/if}
      </div>
    {/if}
    {#if !searching && categorySheet.key && categorySheet.isMobileViewport}
      <CategoryDetailSheet
        flow={categorySheet.key.flow}
        category={categorySheet.key.category}
        slice={categorySheet.slice}
        {selectedMonth}
        monthLabel={selectedMonthLabel}
        monthKeys={cashFlowMonths}
        items={rawItems}
        rates={rateValues}
        {sourceLabel}
        onClose={categorySheet.close}
        onFilter={() => {
          activityView = "list";
          categorySheet.applyFilter();
        }}
        onOpenDetail={openDetail}
      />
    {/if}
    {#if detailItem}
      {@const amount = activityDisplayAmount(detailItem)}
      {@const transaction = transactionForItem(detailItem)}
      {@const invoice = invoiceForItem(detailItem)}
      <div
        class="fixed inset-0 z-[60] overflow-hidden md:flex md:justify-end"
        use:animateDetailEnter
      >
        <div
          aria-hidden="true"
          data-detail-backdrop
          class="pointer-events-none absolute inset-0 bg-inverse/15 md:bg-inverse/40"
        ></div>
        <button
          aria-label="關閉活動明細"
          class="absolute inset-0 hidden md:block"
          onclick={closeDetail}
        ></button>
        <div
          aria-labelledby="activity-detail-title"
          aria-modal="true"
          data-detail-panel
          tabindex="-1"
          use:focusDetail
          class="relative flex outline-none h-full w-full flex-col overflow-hidden bg-card shadow-[-12px_0_32px_rgba(31,41,51,0.16)] md:max-w-[32rem] md:shadow-2xl"
          role="dialog"
        >
          <header
            class="flex shrink-0 items-center justify-between border-b border-ink/10 px-4 py-3 md:px-6"
          >
            <div class="flex min-w-0 items-center gap-2">
              <button
                aria-label="返回活動列表"
                class="flex size-11 shrink-0 items-center justify-center rounded-full text-subtle hover:bg-paper"
                onclick={closeDetail}
                ><ArrowLeft class="size-5 md:hidden" /><X
                  class="hidden size-5 md:block"
                /></button
              >
              <h2
                class="truncate text-lg font-semibold"
                id="activity-detail-title"
              >
                活動明細
              </h2>
            </div>
            <span class="text-caption font-medium text-subtle"
              >{sourceLabel(detailItem)}</span
            >
          </header>

          <div class="min-h-0 flex-1 overflow-y-auto px-5 py-5 md:px-7 md:py-6">
            <section class="border-b border-ink/10 pb-5">
              <div
                class="flex flex-col items-start justify-between gap-4 sm:flex-row"
              >
                <div class="min-w-0">
                  <h3 class="break-words text-xl font-semibold leading-snug">
                    {detailItem.title}
                  </h3>
                  <p class="mt-1 text-sm text-subtle">
                    {formatActivityDate(detailItem)}{#if transaction}
                      · {mappingAccount(transaction)}
                    {/if}
                  </p>
                </div>
                <p
                  class={`shrink-0 pt-1 text-lg font-bold tabular-nums ${detailItem.excludedFromCalculation ? "text-subtle line-through" : (amount ?? 0) < 0 ? "text-coral" : detailItem.source !== "invoice" ? "text-moss" : ""}`}
                >
                  <ActivityAmount
                    item={detailItem}
                    rates={rateValues}
                    exchangeRates={rates.data}
                    detail
                  />
                </p>
              </div>
              <CategoryBadge
                label={detailItem.category}
                categoryId={detailItem.categoryId}
                ai={detailItem.classificationSource === "ai"}
                class="mt-3"
              />
              {#if detailItem.stalePending}<Badge
                  variant="secondary"
                  class="ml-2 mt-3">逾期未入帳</Badge
                >{/if}
              {#if detailItem.excludedFromCalculation}<Badge
                  variant="secondary"
                  class="ml-2 mt-3">已排除計算</Badge
                >{/if}
              {#if transaction && invoice && itemMappingDifference(detailItem) > 0}<Badge
                  variant="secondary"
                  class="ml-2 mt-3 bg-amber-50 text-amber-800"
                  >差額 {formatCurrency(
                    itemMappingDifference(detailItem),
                  )}</Badge
                >{/if}
            </section>

            {#if detailItem.transactionId}
              {@const transactionId = detailItem.transactionId}
              {#key activityKey(detailItem)}<ActivityNoteEditor
                  note={detailItem.note}
                  title={detailItem.title}
                  submitting={noteMutation.isPending &&
                    noteMutation.variables?.transactionId === transactionId}
                  failed={noteMutation.isError &&
                    noteMutation.variables?.transactionId === transactionId}
                  onSave={(note) =>
                    noteMutation.mutateAsync({ transactionId, note })}
                />{/key}
            {/if}

            <section class="border-b border-ink/10 py-5">
              <h3 class="text-base font-semibold">來源名稱</h3>
              <div class="mt-3 grid gap-3">
                {#if transaction}<div class="rounded-xl bg-steel/10 p-4">
                    <p class="text-caption font-semibold text-steel">
                      銀行／信用卡原始名稱
                    </p>
                    <p class="mt-1 break-words font-semibold">
                      {mappingMerchant(transaction)}
                    </p>
                    {#if transaction.description && transaction.description !== mappingMerchant(transaction)}<p
                        class="mt-1 break-words text-caption text-subtle"
                      >
                        {transaction.description}
                      </p>{/if}
                    <p class="mt-1 text-caption text-subtle">
                      {mappingAccount(transaction)} · 實付 {formatCurrency(
                        Math.abs(transaction.amount),
                        transaction.currency,
                      )}
                    </p>
                  </div>{/if}
                {#if detailItem.trade}{@const trade = detailItem.trade}
                  <div class="rounded-xl bg-moss/10 p-4">
                    <p class="text-caption font-semibold text-moss">證券成交</p>
                    <p class="mt-1 break-words font-semibold">
                      {trade.name}{trade.symbol && trade.symbol !== trade.name
                        ? `（${trade.symbol}）`
                        : ""}
                    </p>
                    <p class="mt-1 text-caption text-subtle">
                      {[
                        trade.side,
                        trade.quantity != null
                          ? `${formatPreciseNumber(trade.quantity)} 股`
                          : undefined,
                        trade.price != null
                          ? `成交價 ${formatPreciseNumber(trade.price)}`
                          : undefined,
                        `成交日 ${trade.date}`,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                    <p class="mt-1 text-caption text-subtle">
                      這筆扣款是此成交的交割款，已合併為一筆活動。
                    </p>
                  </div>{/if}
                {#if invoice}<div class="rounded-xl bg-coral/10 p-4">
                    <p class="text-caption font-semibold text-coral">
                      發票商家名稱
                    </p>
                    <p class="mt-1 break-words font-semibold">
                      {invoice.sellerName ?? "電子發票"}
                    </p>
                    <p class="mt-1 text-caption text-subtle">
                      發票 {invoice.invoiceNumber ?? "無發票號碼"} · 總額
                      {formatCurrency(invoice.amount)}
                    </p>
                  </div>{/if}
                {#if !transaction && invoice}<div
                    class="rounded-xl bg-amber-50 p-4 text-amber-900"
                  >
                    <p class="font-semibold">尚未找到銀行／信用卡交易</p>
                    <p class="mt-1 text-caption text-subtle">
                      仍會列入當月支出；你可以在下方手動配對。
                    </p>
                  </div>{/if}
                {#if !transaction && !invoice}<div
                    class="rounded-xl bg-paper p-4"
                  >
                    <p class="text-caption font-semibold text-subtle">
                      來源說明
                    </p>
                    <p class="mt-1 break-words font-semibold">
                      {detailItem.subtitle || detailItem.title}
                    </p>
                  </div>{/if}
              </div>
            </section>

            {#if invoice}<section class="border-b border-ink/10 py-5">
                <h3 class="text-base font-semibold">發票細項</h3>
                {#if detailInvoice.isPending}<p
                    class="mt-3 rounded-xl bg-paper p-4 text-sm text-subtle"
                  >
                    載入發票細項中。
                  </p>{:else if detailInvoice.isError}<p
                    class="mt-3 rounded-xl bg-coral/10 p-4 text-sm text-coral"
                  >
                    無法載入發票細項，請稍後再試。
                  </p>{:else if !detailInvoice.data || detailInvoice.data.items.length === 0}<p
                    class="mt-3 rounded-xl bg-paper p-4 text-sm text-subtle"
                  >
                    此發票沒有品項明細。
                  </p>{:else}<div class="mt-2 divide-y divide-ink/10">
                    {#each detailInvoice.data.items as line (line.id)}<div
                        class="flex items-start justify-between gap-4 py-3"
                      >
                        <div class="min-w-0">
                          <p class="break-words font-medium">
                            {line.description}
                          </p>
                          <p class="mt-1 text-caption text-subtle">
                            {line.quantity != null
                              ? `${formatPreciseNumber(line.quantity)} 件`
                              : "數量未提供"}{line.unitPrice != null
                              ? ` × ${formatCurrency(line.unitPrice)}`
                              : ""}
                          </p>
                        </div>
                        <p class="shrink-0 font-semibold tabular-nums">
                          {formatCurrency(line.amount)}
                        </p>
                      </div>{/each}
                  </div>{/if}
              </section>{/if}

            <section class="py-5">
              <h3 class="text-base font-semibold">活動設定</h3>
              <div class="mt-2 divide-y divide-ink/10">
                <div class="flex items-center justify-between gap-4 py-4">
                  <div>
                    <p class="font-semibold">分類</p>
                    {#if detailItem.classificationSource === "ai"}<p
                        class="mt-1 text-caption text-subtle"
                      >
                        由 AI 自動分類，可直接修改
                      </p>{/if}
                    {#if !detailItem.transactionId}<p
                        class="mt-1 text-caption text-subtle"
                      >
                        {invoice
                          ? "配對銀行／信用卡交易後即可調整"
                          : "此來源目前不支援調整"}
                      </p>{/if}
                  </div>
                  {#if detailItem.transactionId}<Select
                      aria-label={`更新 ${detailItem.title} 分類`}
                      class="h-11 w-40 shrink-0 font-medium text-steel"
                      value={detailItem.categoryId}
                      onchange={(event: Event) =>
                        openCategory(
                          detailItem,
                          (event.currentTarget as HTMLSelectElement).value,
                        )}
                      >{#each categoryOptions as category (category.id)}<option
                          value={category.id}>{category.label}</option
                        >{/each}</Select
                    >{:else}<CategoryBadge
                      label={detailItem.category}
                      categoryId={detailItem.categoryId}
                      ai={detailItem.classificationSource === "ai"}
                    />{/if}
                </div>

                {#if detailItem.transactionId || detailItem.source === "invoice"}<label
                    class="flex cursor-pointer items-center justify-between gap-4 py-4"
                  >
                    <span>
                      <span class="block font-semibold">排除統計計算</span>
                      <span class="mt-1 block text-caption text-subtle"
                        >{detailItem.source === "invoice"
                          ? "現金消費已在提款時計入，可排除以免重複"
                          : detailItem.stalePending
                            ? `授權超過 ${STALE_CARD_AUTHORIZATION_MAX_DAYS} 天仍未入帳，可能已以不同金額入帳（如加油預授權、分期）或取消，已自動不計入收支`
                            : "保留活動，但不計入收支"}</span
                      >
                    </span>
                    <Checkbox
                      aria-label={`${detailItem.excludedFromCalculation ? "恢復" : "排除"} ${detailItem.title} 的統計計算`}
                      checked={detailItem.excludedFromCalculation}
                      disabled={(calculationMutation.isPending &&
                        calculationMutation.variables?.transactionId ===
                          detailItem.transactionId) ||
                        calculationUpdateMutation.isPending ||
                        (invoiceCalculationMutation.isPending &&
                          invoiceCalculationMutation.variables?.invoiceId ===
                            detailItem.invoiceId)}
                      onchange={(event: Event) =>
                        handleCalculationChange(detailItem, event)}
                    />
                  </label>{/if}

                {#if detailItem.transactionId && detailItem.excludedFromCalculation && !detailItem.stalePending && detailItem.classificationSource !== "user_rule" && detailItem.classificationSource !== "system_rule" && detailItem.classificationSource !== "auto_transfer" && detailItem.classificationSource !== "auto_offset"}<div
                    class="flex items-center justify-between gap-4 py-4"
                  >
                    <div class="min-w-0">
                      <p class="font-semibold">自動排除相同摘要</p>
                      <p class="mt-1 text-caption text-subtle">
                        為「{detailItem.classificationPattern ??
                          detailItem.title}」建立規則，之後符合的活動自動不計入
                      </p>
                    </div>
                    <Button
                      class="h-11 shrink-0 whitespace-nowrap"
                      variant="outline"
                      onclick={() => openExclusionRule(detailItem)}
                      >建立規則</Button
                    >
                  </div>{/if}

                {#if invoice}<div
                    class="flex items-center justify-between gap-4 py-4"
                  >
                    <div class="min-w-0">
                      <p class="font-semibold">發票配對</p>
                      <p
                        class={`mt-1 text-caption ${transaction ? "text-moss" : "text-coral"}`}
                      >
                        {transaction ? "已配對，可變更或解除" : "尚未配對"}
                      </p>
                    </div>
                    <Button
                      class="h-11 shrink-0 whitespace-nowrap"
                      variant={transaction ? "outline" : "default"}
                      onclick={() => openMapping(detailItem)}
                      >{transaction ? "管理配對" : "配對交易"}</Button
                    >
                  </div>{/if}

                {#if transaction && canUseRecurringSource(transaction) && activityDateKey(detailItem)}
                  {#key transaction.id}
                    {#await import("./components/RecurringExpenses.svelte") then module}
                      <module.default
                        {api}
                        source={{
                          transaction,
                          name: detailItem.title,
                          date: activityDateKey(detailItem),
                        }}
                      />
                    {/await}
                  {/key}
                {/if}

                {#if detailItem.manual && detailItem.transactionId}{@const manualId =
                    detailItem.transactionId}{@const confirming =
                    manualDeleteConfirmKey === activityKey(detailItem)}
                  <div class="flex items-center justify-between gap-4 py-4">
                    <div class="min-w-0">
                      <p class="font-semibold">手動記錄</p>
                      <p
                        aria-live="polite"
                        class={`mt-1 text-caption ${manualDeleteMutation.isError ? "text-coral" : "text-subtle"}`}
                      >
                        {manualDeleteMutation.isError
                          ? "刪除失敗，請稍後再試"
                          : confirming
                            ? "刪除後無法復原，現金餘額會一併調整"
                            : "由 AI 助理記錄，可在此刪除"}
                      </p>
                    </div>
                    <Button
                      class="h-11 shrink-0 whitespace-nowrap"
                      variant={confirming ? "destructive" : "outline"}
                      disabled={manualDeleteMutation.isPending}
                      onclick={() => {
                        if (confirming) manualDeleteMutation.mutate(manualId);
                        else manualDeleteConfirmKey = activityKey(detailItem);
                      }}>{confirming ? "確認刪除" : "刪除"}</Button
                    >
                  </div>{/if}
              </div>
            </section>
          </div>
        </div>
      </div>
    {/if}
    {#if pending}
      <CategoryUpdateDialog
        update={pending}
        {categories}
        matchCount={countMatches(pending)}
        submitting={categoryMutation.isPending}
        failed={categoryMutation.isError}
        onCancel={() => (pending = null)}
        onSubmit={(input) => categoryMutation.mutate(input)}
      />
    {/if}
    {#if pendingCalculation}
      <CalculationUpdateDialog
        bind:update={pendingCalculation}
        {categoryOptions}
        matchCount={countMatches(pendingCalculation)}
        submitting={calculationUpdateMutation.isPending}
        failed={calculationUpdateMutation.isError}
        onCancel={() => (pendingCalculation = null)}
        onSubmit={(input) => calculationUpdateMutation.mutate(input)}
      />
    {/if}
    {#if mappingDialog}<div
        aria-modal="true"
        class="fixed inset-0 z-[75] flex items-end bg-inverse/45 md:items-center md:justify-center md:p-6"
        role="dialog"
      >
        <div
          class="max-h-[92vh] w-full overflow-y-auto rounded-t-2xl bg-card p-5 shadow-2xl md:max-w-xl md:rounded-2xl md:p-6"
        >
          <div
            class="mx-auto mb-4 h-1.5 w-14 rounded-full bg-ink/20 md:hidden"
          ></div>
          <div class="flex items-start justify-between gap-4">
            <div class="min-w-0">
              <h2 class="text-xl font-semibold">
                {mappingDialog.step === "actions"
                  ? "管理配對"
                  : mappingDialog.step === "confirm"
                    ? "確認合併這兩筆？"
                    : "選擇候選交易"}
              </h2>
              {#if mappingDialog.step === "candidates"}<p
                  class="mt-1 truncate text-sm text-subtle"
                >
                  發票：{mappingDialog.invoice.sellerName ?? "電子發票"} ·
                  {formatCurrency(mappingDialog.invoice.amount)}
                </p>{:else if mappingDialog.step === "confirm"}<p
                  class="mt-1 text-sm text-subtle"
                >
                  合併後活動只顯示一筆，支出採銀行／信用卡實付金額。
                </p>{/if}
            </div>
            <button
              aria-label="關閉配對視窗"
              class="flex size-11 shrink-0 items-center justify-center rounded-full text-subtle hover:bg-paper"
              onclick={() => (mappingDialog = null)}
              ><X class="size-5" /></button
            >
          </div>

          {#if mappingDialog.step === "actions"}
            {@const transaction = selectedMappingTransaction()}
            {#if transaction}<div
                class="mt-5 rounded-xl border border-steel/30 bg-steel/5 p-4"
              >
                <div class="flex items-start justify-between gap-4">
                  <div class="min-w-0">
                    <p class="truncate font-semibold">
                      {mappingDialog.invoice.sellerName ?? "電子發票"}
                    </p>
                    <p class="mt-1 truncate text-caption text-subtle">
                      信用卡＋發票 · {mappingDialog.invoice.invoiceNumber ??
                        "無發票號碼"}
                    </p>
                  </div>
                  <p class="shrink-0 font-semibold text-coral">
                    {formatCurrency(-Math.abs(transaction.amount))}
                  </p>
                </div>
                {#if mappingDifference(mappingDialog.invoice, transaction) > 0}<Badge
                    variant="secondary"
                    class="mt-3 bg-amber-50 text-amber-800"
                    >差額 {formatCurrency(
                      mappingDifference(mappingDialog.invoice, transaction),
                    )}</Badge
                  >{/if}
              </div>{/if}
            <div class="mt-5 grid gap-3">
              <Button
                class="h-12 justify-start gap-3"
                variant="outline"
                onclick={() => (mappingDialog!.step = "candidates")}
                ><Link2 class="size-4 text-steel" />變更配對</Button
              >
              <Button
                class="h-12 justify-start gap-3 text-coral"
                disabled={separationMutation.isPending}
                variant="outline"
                onclick={() =>
                  separationMutation.mutate(mappingDialog!.invoice.id)}
                ><Unlink2 class="size-4" />{separationMutation.isPending
                  ? "解除中…"
                  : "解除並保持分開"}</Button
              >
            </div>
          {:else if mappingDialog.step === "candidates"}
            <div class="mt-5 grid max-h-[52vh] gap-3 overflow-y-auto pr-1">
              {#if mappingCandidates.length === 0}<div
                  class="rounded-xl border border-dashed border-ink/15 bg-paper p-6 text-center"
                >
                  <p class="font-semibold">沒有可配對的支出</p>
                  <p class="mt-1 text-caption text-subtle">
                    只列出發票日當天，或發票日前 {MANUAL_INVOICE_MATCH_MAX_EARLY_DAYS}
                    天到後 {MANUAL_INVOICE_MATCH_MAX_DAYS} 天內金額相同、尚未配對的
                    TWD 銀行或信用卡支出。
                  </p>
                </div>{:else}{#each mappingCandidates as transaction (transaction.id)}{@const difference =
                    mappingDifference(
                      mappingDialog.invoice,
                      transaction,
                    )}{@const dayGap = invoiceTransactionDayGap(
                    transaction,
                    mappingDialog.invoice,
                  )}<button
                    aria-pressed={mappingDialog.transactionId ===
                      transaction.id}
                    class={`min-h-24 rounded-xl border p-4 text-left transition ${mappingDialog.transactionId === transaction.id ? "border-steel bg-steel/10 ring-2 ring-steel/15" : "border-ink/10 hover:border-steel/40 hover:bg-paper"}`}
                    onclick={() => chooseMappingTransaction(transaction.id)}
                  >
                    <span class="flex items-start justify-between gap-3">
                      <span class="min-w-0">
                        <span class="block truncate font-semibold"
                          >{mappingMerchant(transaction)}</span
                        >
                        <span
                          class="mt-1 block truncate text-caption text-subtle"
                          >{mappingAccount(transaction)} · {formatDate(
                            transaction.authorizedAt ??
                              transaction.postedDate ??
                              "",
                          )}</span
                        >
                      </span>
                      <span class="shrink-0 font-semibold text-coral"
                        >{formatCurrency(-Math.abs(transaction.amount))}</span
                      >
                    </span>
                    <span class="mt-3 flex flex-wrap items-center gap-2">
                      <Badge variant="secondary" class="bg-moss/10 text-moss"
                        >{dayGap
                          ? `${dayGap > 0 ? "晚" : "早"} ${Math.abs(dayGap)} 天`
                          : "同一天"}</Badge
                      >
                      {#if difference > 0}<Badge
                          variant="secondary"
                          class="bg-amber-50 text-amber-800"
                          >差額 {formatCurrency(difference)}</Badge
                        >{/if}
                    </span>
                  </button>{/each}{/if}
            </div>
            <p class="mt-4 text-caption text-subtle">
              依日期與金額接近排序；商家名稱可能因支付工具而不同，最後由你決定。
            </p>
            <div class="mt-5 grid grid-cols-[7rem_1fr] gap-3">
              <Button
                class="h-12"
                variant="secondary"
                onclick={() => (mappingDialog = null)}>取消</Button
              ><Button
                class="h-12"
                disabled={!mappingDialog.transactionId}
                onclick={() => (mappingDialog!.step = "confirm")}>下一步</Button
              >
            </div>
          {:else}
            {@const transaction = selectedMappingTransaction()}
            {#if transaction}{@const difference = mappingDifference(
                mappingDialog.invoice,
                transaction,
              )}
              {@const summary = invoiceRuleSummary(
                mappingDialog.invoice,
                transaction,
              )}
              {@const prefix = mappingDialog.summaryPrefix?.trim()}
              <div class="mt-5 grid gap-3">
                <div class="rounded-xl bg-coral/10 p-4">
                  <p class="text-caption font-semibold text-coral">發票</p>
                  <div class="mt-2 flex items-center justify-between gap-4">
                    <p class="truncate font-semibold">
                      {mappingDialog.invoice.sellerName ?? "電子發票"}
                    </p>
                    <p class="shrink-0 font-semibold">
                      {formatCurrency(mappingDialog.invoice.amount)}
                    </p>
                  </div>
                </div>
                <ArrowDown class="mx-auto size-5 text-steel" />
                <div class="rounded-xl bg-steel/10 p-4">
                  <p class="text-caption font-semibold text-steel">
                    銀行／信用卡
                  </p>
                  <div class="mt-2 flex items-center justify-between gap-4">
                    <p class="truncate font-semibold">
                      {mappingMerchant(transaction)}
                    </p>
                    <p class="shrink-0 font-semibold">
                      {formatCurrency(Math.abs(transaction.amount))}
                    </p>
                  </div>
                </div>
                {#if difference > 0}<div
                    class="rounded-xl bg-amber-50 p-4 text-amber-900"
                  >
                    <p class="font-semibold">
                      差額 {formatCurrency(difference)}
                    </p>
                    <p class="mt-1 text-caption text-subtle">
                      {mappingDialog.invoice.amount >
                      Math.abs(transaction.amount)
                        ? "可能來自 LINE Pay 點數或其他折抵"
                        : "發票可能只含部分金額，其餘另有發票或未開立"}
                    </p>
                  </div>{/if}
                <p class="text-caption text-subtle">
                  當月支出將計入 {formatCurrency(
                    Math.abs(transaction.amount),
                  )}，發票資料保留在合併紀錄中。
                </p>
                {#if summary}
                  <div class="grid gap-2 rounded-xl border border-ink/10 p-4">
                    <label
                      class="flex items-center gap-2 text-sm font-semibold"
                    >
                      <Checkbox
                        checked={prefix !== undefined}
                        onchange={(event: Event) => {
                          mappingDialog!.summaryPrefix = (
                            event.currentTarget as HTMLInputElement
                          ).checked
                            ? (
                                (summary.match(/^.+?－/u) ??
                                  summary.match(/^.+?-/u))?.[0] ?? summary
                              ).slice(0, 200)
                            : undefined;
                        }}
                      />
                      以後自動配對相同賣方與刷卡摘要
                    </label>
                    {#if prefix !== undefined}
                      <p class="text-caption text-subtle">
                        發票賣方須為「{mappingDialog.invoice
                          .sellerName}」。同日刷卡實付較多且雙方都只有一個候選時才會配對，也適用於既有紀錄。
                      </p>
                      <label class="grid gap-1 text-sm"
                        >刷卡摘要開頭
                        <Input
                          bind:value={mappingDialog.summaryPrefix}
                          maxlength={200}
                        />
                      </label>
                      <p class="break-words text-caption text-subtle">
                        本次摘要為「{summary}」，可移除每筆會變動的店名或訂單編號。
                      </p>
                      {#if !prefix || !summary.startsWith(prefix)}
                        <p class="text-caption text-coral">
                          請輸入本次刷卡摘要的開頭文字。
                        </p>
                      {/if}
                    {/if}
                  </div>
                {/if}
              </div>
              <div class="mt-5 grid grid-cols-[7rem_1fr] gap-3">
                <Button
                  class="h-12"
                  variant="secondary"
                  onclick={() => (mappingDialog!.step = "candidates")}
                  >返回</Button
                ><Button
                  class="h-12"
                  disabled={mappingMutation.isPending ||
                    (prefix !== undefined &&
                      (!prefix || !summary.startsWith(prefix)))}
                  onclick={() =>
                    mappingMutation.mutate({
                      invoiceId: mappingDialog!.invoice.id,
                      transactionId: transaction.id,
                      summaryPrefix: prefix,
                    })}
                  >{mappingMutation.isPending ? "配對中…" : "確認配對"}</Button
                >
              </div>
            {:else}<p class="mt-5 text-sm text-coral">
                找不到選取的交易，請返回重新選擇。
              </p>{/if}
          {/if}

          {#if mappingMutation.isError || separationMutation.isError}<p
              class="mt-4 text-sm font-medium text-coral"
            >
              無法更新配對，資料可能已變更，請重新整理後再試。
            </p>{/if}
        </div>
      </div>{/if}
    {#if mappingNotice}<div
        aria-live="polite"
        class="fixed left-1/2 top-20 z-[85] flex w-[min(22rem,calc(100vw-2rem))] -translate-x-1/2 items-center gap-3 rounded-xl bg-inverse px-4 py-3 text-sm font-semibold text-white shadow-xl"
      >
        <Check class="size-5 shrink-0 text-lime-300" />{mappingNotice}
      </div>{/if}
  {/if}
</div>
