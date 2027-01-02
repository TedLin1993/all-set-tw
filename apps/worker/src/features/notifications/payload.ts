import type {
  ConnectorId,
  NotificationPreferences,
  PaymentReminder,
  SyncErrorCode,
  SyncNotificationStatus,
} from "@taiwan-fin-hub/shared";
import {
  connectorCatalog,
  describeDueDay,
  syncOutageLabel,
} from "@taiwan-fin-hub/shared";
import type { MaturityReminder } from "./deposit-maturity";

export type SyncNotificationEvent = {
  connectorId: ConnectorId;
  status: SyncNotificationStatus;
  trigger?: "manual" | "scheduled";
  errorCode?: SyncErrorCode | null;
};

export type PushNotificationPayload = {
  title: string;
  body: string;
  url: string;
  tag: string;
};

export function syncNotificationPayload(
  event: SyncNotificationEvent,
): PushNotificationPayload {
  const connector = connectorCatalog[event.connectorId].title;
  if (event.status === "success") {
    return {
      title: "同步完成",
      body: `${connector}已完成${event.trigger === "manual" ? "" : "排程"}同步，開啟 App 查看結果。`,
      url: "/#/overview",
      tag: `sync-${event.connectorId}-success`,
    };
  }

  if (event.status === "needs_user_action") {
    return {
      title: "需要你的操作",
      body: `${connector}需要重新驗證，請開啟 App 處理。`,
      url: "/#/data-sources",
      tag: `sync-${event.connectorId}-needs-action`,
    };
  }

  const outage = syncOutageLabel(event.errorCode);
  return {
    title: "同步失敗",
    body: outage
      ? `${connector}${outage}，沿用上次資料。`
      : `${connector}同步失敗，請開啟 App 查看狀態。`,
    url: "/#/data-sources",
    tag: `sync-${event.connectorId}-failed`,
  };
}

export function scheduledSyncSummaryPayload(
  events: SyncNotificationEvent[],
  reminders: PaymentReminder[] = [],
  maturities: MaturityReminder[] = [],
): PushNotificationPayload {
  const success = events.filter((event) => event.status === "success").length;
  const failed = events.filter((event) => event.status === "failed").length;
  const needsUserAction = events.filter(
    (event) => event.status === "needs_user_action",
  ).length;
  const status = summaryStatus(events);
  const payment = reminderSummary(reminders, maturities);

  if (status === "success") {
    if (payment)
      return {
        title: `同步完成，${payment.label}`,
        body: payment.detail,
        url: "/#/overview",
        tag: "sync-default-schedule-success",
      };
    return {
      title: "同步完成",
      body: "每日同步已完成，開啟 App 查看結果。",
      url: "/#/overview",
      tag: "sync-default-schedule-success",
    };
  }

  const outages = events.flatMap((event) => {
    const label = syncOutageLabel(event.errorCode);
    return label
      ? [`${connectorCatalog[event.connectorId].title}${label}`]
      : [];
  });
  const outageDetail = outages.length
    ? `（${outages.slice(0, 2).join("、")}${outages.length > 2 ? `等 ${outages.length} 個來源` : ""}）`
    : "";
  const counts = [
    success > 0 ? `成功 ${success}` : null,
    failed > 0 ? `失敗 ${failed}${outageDetail}` : null,
    needsUserAction > 0 ? `需處理 ${needsUserAction}` : null,
  ].filter((count): count is string => count !== null);

  return {
    title:
      status === "needs_user_action"
        ? "同步完成，需要你的操作"
        : "同步完成，部分失敗",
    body: `預設排程同步完成：${counts.join("、")}。${payment ? `另有 ${payment.label}：${payment.detail}` : ""}`,
    url: "/#/data-sources",
    tag:
      status === "needs_user_action"
        ? "sync-default-schedule-needs-action"
        : "sync-default-schedule-failed",
  };
}

export function summaryStatus(
  events: SyncNotificationEvent[],
): SyncNotificationStatus {
  if (events.some((event) => event.status === "needs_user_action")) {
    return "needs_user_action";
  }
  if (events.some((event) => event.status === "failed")) return "failed";
  return "success";
}

export function shouldNotify(
  preferences: NotificationPreferences,
  status: SyncNotificationStatus,
) {
  if (status === "success") return preferences.success;
  if (status === "needs_user_action") return preferences.needsUserAction;
  return preferences.failed;
}

/** 今天或明天到期、扣款未完成、扣款帳戶餘額不足或已過期限：即使同步成功通知關閉，也照樣送出摘要。 */
export function isUrgentPaymentReminder(reminder: PaymentReminder) {
  return (
    reminder.state === "collection_failed" ||
    reminder.state === "insufficient_funds" ||
    reminder.state === "overdue" ||
    (reminder.daysUntilDue !== undefined && reminder.daysUntilDue <= 1)
  );
}

/**
 * 預設排程摘要的推播內容；不需送出時回傳 null。
 * 繳款與定存到期提醒附在同一則推播，不另外送出，且只寫機構與天數、不含金額。
 * 定存只收今天到期，一律視為緊急。
 * 同步狀態的通知被關閉、只因緊急繳款而送出時，不帶入該同步狀態的內容。
 * 批次成員都被略過而沒有同步結果時，只有緊急提醒會送出，且只含提醒內容。
 */
export function scheduledSummaryNotification(
  preferences: NotificationPreferences,
  events: SyncNotificationEvent[],
  reminders: PaymentReminder[],
  maturities: MaturityReminder[] = [],
): PushNotificationPayload | null {
  const included = preferences.paymentDue ? reminders : [];
  const includedMaturities = preferences.paymentDue ? maturities : [];
  const synced = events.length > 0;
  const status = summaryStatus(events);
  if (synced && shouldNotify(preferences, status))
    return scheduledSyncSummaryPayload(events, included, includedMaturities);
  if (
    !included.some(isUrgentPaymentReminder) &&
    includedMaturities.length === 0
  )
    return null;
  if (synced && status === "success")
    return scheduledSyncSummaryPayload(events, included, includedMaturities);
  const payment = reminderSummary(included, includedMaturities)!;
  return {
    title: payment.label,
    body: payment.detail,
    url: "/#/overview",
    tag: "sync-default-schedule-payment-due",
  };
}

function paymentPhrase(reminder: PaymentReminder) {
  if (reminder.state === "collection_failed")
    return `${reminder.name}扣款未完成`;
  // 推播只寫機構名稱，不帶帳號末碼與差額。
  if (reminder.state === "insufficient_funds")
    return `${reminder.paymentAccount?.institution ?? "扣款帳戶"}帳戶餘額可能不足以扣繳${reminder.name}`;
  const day = describeDueDay(reminder);
  const phrase = /^\d/.test(day)
    ? `${reminder.name} ${day}`
    : `${reminder.name}${day}`;
  // 與總覽一致：狀態未確定或已過期限時不直接判定未繳。
  if (reminder.state === "due") return phrase;
  if (reminder.kind === "loan") return `${phrase}（請確認餘額）`;
  return `${phrase}（請確認是否已繳）`;
}

function paymentReminderSummary(reminders: PaymentReminder[]) {
  if (reminders.length === 0) return null;
  const needsAttention = reminders.some(
    (item) =>
      item.state === "overdue" ||
      item.state === "collection_failed" ||
      item.state === "insufficient_funds",
  );
  const listed = reminders.slice(0, 2).map(paymentPhrase).join("、");
  return {
    label: needsAttention
      ? `${reminders.length} 筆繳款需要留意`
      : `${reminders.length} 筆繳款即將到期`,
    detail: `${listed}${reminders.length > 2 ? ` 等 ${reminders.length} 筆` : ""}。`,
  };
}

function maturityPhrase(reminder: MaturityReminder) {
  const deposits =
    reminder.count > 1
      ? `${reminder.institution} ${reminder.count} 筆定存`
      : `${reminder.institution}定存`;
  return `${deposits}今天到期`;
}

function maturityReminderSummary(maturities: MaturityReminder[]) {
  if (maturities.length === 0) return null;
  const count = maturities.reduce((sum, item) => sum + item.count, 0);
  const listed = maturities.slice(0, 2).map(maturityPhrase).join("、");
  return {
    label: `${count} 筆定存今天到期`,
    detail: `${listed}${maturities.length > 2 ? ` 等 ${count} 筆` : ""}。`,
  };
}

function reminderSummary(
  reminders: PaymentReminder[],
  maturities: MaturityReminder[],
) {
  const parts = [
    paymentReminderSummary(reminders),
    maturityReminderSummary(maturities),
  ].filter((part) => part !== null);
  if (parts.length === 0) return null;
  return {
    label: parts.map((part) => part.label).join("、"),
    detail: parts.map((part) => part.detail).join(""),
  };
}
