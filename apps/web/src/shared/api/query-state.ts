/**
 * 查詢失敗且沒有任何資料可顯示時才視為載入失敗。
 * 背景重抓失敗（離線冷啟動、工作階段過期）時 TanStack Query 會保留上次的資料，
 * 包含從本機快取還原的資料，此時畫面應繼續顯示，而不是改成錯誤頁。
 */
export function isFailedWithoutData(query: {
  isError: boolean;
  data: unknown;
}): boolean {
  return query.isError && query.data === undefined;
}
