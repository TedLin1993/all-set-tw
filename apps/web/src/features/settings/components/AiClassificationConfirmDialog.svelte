<script lang="ts">
  import Button from "@/shared/ui/Button.svelte";
  import { formatNumber } from "@/shared/format/financial";

  // 設定總覽的 AI 卡片與分類頁的面板共用，啟用前看到的說明一致。
  let {
    action,
    classifiedCount = 0,
    onCancel,
    onConfirm,
  }: {
    action: "enable" | "backfill" | "clear";
    classifiedCount?: number;
    onCancel: () => void;
    onConfirm: () => void;
  } = $props();
</script>

<div
  aria-modal="true"
  aria-labelledby="ai-classification-confirm-title"
  class="fixed inset-0 z-[70] flex items-end bg-inverse/45 md:items-center md:justify-center md:p-6"
  role="dialog"
>
  <div
    class="max-h-[88vh] w-full overflow-y-auto rounded-t-2xl bg-card p-5 shadow-2xl md:max-w-lg md:rounded-2xl md:p-6"
  >
    <h2 id="ai-classification-confirm-title" class="text-xl font-semibold">
      {action === "enable"
        ? "啟用 AI 自動分類"
        : action === "backfill"
          ? "自動分類過往紀錄"
          : "清除 AI 分類結果"}
    </h2>
    <ul
      class="mt-4 grid list-disc gap-2 pl-5 text-sm leading-relaxed text-subtle"
    >
      {#if action === "enable"}
        <li>
          啟用後同步進來的活動，除了手動分類、自訂規則、轉帳與退費配對，以及繳卡費、證券交割等不計入收支的系統規則，都會由
          Cloudflare Workers AI 依各分類的定義判斷；判斷不出來的維持原分類。
        </li>
        <li>啟用前的紀錄不會自動處理；需要時可按「自動分類過往紀錄」。</li>
        <li>
          會送出交易摘要、金額與配對到的電子發票品項，在你自己的 Cloudflare
          帳號內處理。
        </li>
        <li>
          使用 Workers AI 每日免費額度，與驗證碼辨識共用。每天最多分類 2,000
          筆，約佔一半額度；超過時隔天自動繼續。
        </li>
        <li>
          手動分類、自訂規則，以及繳卡費、證券交割等不計入收支的系統規則永遠優先；AI
          分類的活動可以直接改分類。
        </li>
      {:else if action === "backfill"}
        <li>
          處理目前未分類與系統規則分類的活動；不會改動手動分類、自訂規則，以及繳卡費、證券交割等不計入收支的系統規則。
        </li>
        <li>
          在背景由新到舊逐月處理，可以離開此頁；完成後活動頁會顯示新分類。
        </li>
        <li>每天最多分類 2,000 筆；超過時隔天自動繼續。</li>
      {:else}
        <li>
          由 AI 分類的 {formatNumber(classifiedCount)}
          筆活動會回到規則分類或未分類；手動分類與自訂規則不受影響。
        </li>
        <li>之後可以重新執行「自動分類過往紀錄」。</li>
      {/if}
    </ul>
    <div class="mt-5 grid grid-cols-2 gap-3">
      <Button variant="secondary" onclick={onCancel}>取消</Button>
      <Button
        variant={action === "clear" ? "destructive" : "default"}
        onclick={onConfirm}
        >{action === "enable"
          ? "啟用"
          : action === "backfill"
            ? "開始分類"
            : "清除"}</Button
      >
    </div>
  </div>
</div>
