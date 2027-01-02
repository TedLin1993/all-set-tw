import { retiredConnectors, syncOutageLabel } from "@taiwan-fin-hub/shared";
import type { SyncJobRow } from "./types";

export type SyncSourceStatus =
  | "unconfigured"
  | "needs_action"
  | "unavailable"
  | "healthy"
  | "not_synced"
  | "retired";

type SyncJobStatusInput = Pick<
  SyncJobRow,
  "connectorId" | "configured" | "lastStatus" | "lastSuccessAt"
> &
  Partial<Pick<SyncJobRow, "lastErrorCode">>;

/** 官方維護中或暫時無法連線的顯示文字；使用者不需處理，其他狀態回傳 undefined。 */
export function getSyncOutageLabel(
  job: Pick<SyncJobRow, "lastStatus" | "lastErrorCode"> | undefined,
) {
  return job?.lastStatus === "failed"
    ? syncOutageLabel(job.lastErrorCode)
    : undefined;
}

export function getSyncSourceStatus(
  job: SyncJobStatusInput | undefined,
  configured = job?.configured ?? false,
): SyncSourceStatus {
  if (!configured) return "unconfigured";
  if (job && retiredConnectors[job.connectorId]) return "retired";
  if (job?.lastStatus === "failed" && syncOutageLabel(job.lastErrorCode))
    return "unavailable";
  if (job?.lastStatus === "failed" || job?.lastStatus === "needs_user_action")
    return "needs_action";
  return job?.lastSuccessAt ? "healthy" : "not_synced";
}

export function getSyncSourceStatusLabel(status: SyncSourceStatus) {
  switch (status) {
    case "unconfigured":
      return "未設定";
    case "not_synced":
      return "等待首次同步";
    case "needs_action":
      return "需要處理";
    case "unavailable":
      return "暫時無法更新";
    case "healthy":
      return "正常";
    case "retired":
      return "已停止服務";
  }
}

export function isActionableSyncJob(
  job: SyncJobStatusInput | undefined,
): boolean {
  return getSyncSourceStatus(job) === "needs_action";
}

/** 已設定且仍在服務的來源；已停止服務的來源不列入正常、需要處理與過期的統計。 */
export function getConfiguredSyncJobs(jobs: SyncJobRow[]) {
  return jobs.filter(
    (job) =>
      job.configured &&
      job.scope === "all" &&
      !retiredConnectors[job.connectorId],
  );
}

export function getActionableSyncJobs(jobs: SyncJobRow[]) {
  return getConfiguredSyncJobs(jobs).filter(isActionableSyncJob);
}

export function getUnavailableSyncJobs(jobs: SyncJobRow[]) {
  return getConfiguredSyncJobs(jobs).filter(
    (job) => getSyncSourceStatus(job) === "unavailable",
  );
}

export function getHealthySyncJobs(jobs: SyncJobRow[]) {
  return getConfiguredSyncJobs(jobs).filter(
    (job) => getSyncSourceStatus(job) === "healthy",
  );
}

export function getPendingSyncJobs(jobs: SyncJobRow[]) {
  return getConfiguredSyncJobs(jobs).filter(
    (job) => getSyncSourceStatus(job) === "not_synced",
  );
}
