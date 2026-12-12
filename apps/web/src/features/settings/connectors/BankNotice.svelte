<script lang="ts">
  import { createQuery } from "@tanstack/svelte-query";
  import { ExternalLink, Megaphone } from "@lucide/svelte";
  import { bankNoticePages, type NoticeBank } from "@taiwan-fin-hub/shared";
  import { bankNoticeQuery } from "@/data/connectors/queries";
  import type { ApiClient } from "@/shared/api/client";

  let {
    api,
    bank,
    lastRunAt,
  }: { api: ApiClient; bank: NoticeBank; lastRunAt: string } = $props();
  const query = createQuery(() => bankNoticeQuery(() => api, bank, lastRunAt));
  const notice = $derived(query.data?.notice);
  const service = {
    online: "網路銀行",
    mobile: "行動銀行",
    both: "網路銀行與行動銀行",
    card: "信用卡服務",
    system: "銀行系統",
  };
  const taipei = new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
</script>

<aside class="mt-2 text-sm" aria-label="銀行公告" aria-live="polite">
  {#if notice}
    <div class="mb-1.5 rounded-lg border border-border bg-muted/40 p-3">
      <p class="flex items-center gap-2 font-medium">
        <Megaphone class="size-4 shrink-0" />
        同步時可能受到維護影響
      </p>
      <p class="mt-1 text-muted-foreground">
        {notice.overseasOnly ? "台灣以外地區的" : ""}{service[
          notice.service
        ]}維護時段（台灣時間）
      </p>
      <p class="tabular-nums">
        {taipei.format(Date.parse(notice.startsAt))} ～ {taipei.format(
          Date.parse(notice.endsAt),
        )}
      </p>
      <p class="mt-1 text-muted-foreground">
        可在公告時段結束後再試，實際恢復時間以銀行公告為準。
      </p>
    </div>
  {:else if query.isPending}
    <p>正在查詢銀行維護公告…</p>
  {:else if query.isError || !query.data || query.data.lookupFailed}
    <p>無法完整讀取銀行公告，請至銀行官網確認是否維護。</p>
  {:else}
    <p>未找到涵蓋同步時段的維護公告，無法確認是否因維護而失敗。</p>
  {/if}
  <a
    href={notice?.url ?? bankNoticePages[bank]}
    target="_blank"
    rel="noopener noreferrer"
    class="inline-flex items-center gap-1 text-steel underline underline-offset-4"
  >
    {notice ? "查看這則官方公告" : "查看銀行官方公告"}
    <ExternalLink class="size-3.5" />
  </a>
</aside>
