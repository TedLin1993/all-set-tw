import type { ConnectorId } from "@taiwan-fin-hub/shared";

/** 同一輪商家判斷中回答無法解讀的筆數，交易浮水印改變後失效。 */
export type RecurringMerchantProgress = { skip: number; watermark: string };

export type SyncQueueMessage =
  | { type: "run-next-scheduled-sync" }
  | { type: "finalize-scheduled-batch" }
  | { type: "run-einvoice-chunk"; runId: string }
  | { type: "run-tdcc-chunk"; runId: string }
  | { type: "run-manual-sync"; runId: string }
  | { type: "run-ai-classification" }
  | {
      type: "judge-recurring-merchants";
      progress?: RecurringMerchantProgress;
    };

export interface Env {
  DB: D1Database;
  SYNC_QUEUE: Queue<SyncQueueMessage>;
  ASSETS: Fetcher;
  BROWSER: Fetcher;
  AI: Ai;
  MEGABANK_EGRESS: DurableObjectNamespace;
  FUBON_EGRESS: DurableObjectNamespace;
  CRYPTO_BROWSER_EGRESS: DurableObjectNamespace;
  CONFIG_ENCRYPTION_KEY?: string;
  GENERATED_CONFIG_ENCRYPTION_KEY?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  TEAM_DOMAIN?: string;
  POLICY_AUD?: string;
  POLICY_AUDS?: string;
  DEMO_MODE?: string | boolean;
  LOCAL_DEV_MODE?: string | boolean;
  CTBC_API_RELAY_URL?: string;
  CTBC_API_RELAY_TOKEN?: string;
}

export type Variables = {
  connectorId: ConnectorId;
  /** Access 驗證後的登入 email；Demo、本機略過登入或 service token 時沒有值。 */
  accessEmail?: string;
};

export type AppBindings = {
  Bindings: Env;
  Variables: Variables;
};
