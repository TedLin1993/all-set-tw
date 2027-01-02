<script lang="ts">
  import { connectorCatalog } from "@taiwan-fin-hub/shared";
  import type { ApiClient } from "@/shared/api/client";
  import type { ConnectorId, SyncJobRow } from "@/data/connectors/types";
  import Button from "@/shared/ui/Button.svelte";
  import UnlinkConnector from "./UnlinkConnector.svelte";

  let {
    api,
    connectorId,
    successorId,
    job,
    demoMode,
    openConnector,
    onUnlinked,
  }: {
    api: ApiClient;
    connectorId: ConnectorId;
    /** 承接這個來源的銀行。 */
    successorId: ConnectorId;
    job: SyncJobRow | undefined;
    demoMode: boolean;
    openConnector: (id: ConnectorId) => void;
    onUnlinked: () => void;
  } = $props();
  const title = $derived(connectorCatalog[connectorId].title);
  const successorTitle = $derived(connectorCatalog[successorId].title);
</script>

<h3 class="text-base font-semibold">{title}已併入{successorTitle}</h3>
<p class="mt-1 text-sm leading-relaxed text-muted-foreground">
  原本的網路銀行與 App 已停止服務，這裡不會再同步。要繼續更新，請改用{successorTitle}的帳號密碼連接{successorTitle}。
</p>
<Button class="mt-4" size="sm" onclick={() => openConnector(successorId)}
  >前往{successorTitle}</Button
>
{#if job?.configured}
  <p class="mt-5 text-sm leading-relaxed text-muted-foreground">
    過去的交易與帳單都會保留，請先不要選擇「解除連結並刪除資料」。{successorTitle}同步到轉入的存款後，這裡的舊存款帳戶會自動停用，不會重複計算；定存和仍有欠款的信用卡會先保留。
  </p>
  <UnlinkConnector
    {api}
    {connectorId}
    {title}
    {demoMode}
    syncBusy={job.running}
    credentialBusy={false}
    {onUnlinked}
  />
{/if}
