export interface BadgeNavigator {
  setAppBadge?: (contents?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
}

/**
 * 更新 PWA 主畫面圖示紅點數字（Badging API，支援 iOS 16.4+ PWA 與 Android/桌面 PWA）。
 * 不支援或遭權限拒絕時靜默略過。
 */
export async function setAppBadgeCount(
  count: number,
  target: BadgeNavigator | undefined = typeof navigator === "undefined"
    ? undefined
    : (navigator as Navigator & BadgeNavigator),
): Promise<void> {
  if (!target) return;
  const normalized = Number.isFinite(count)
    ? Math.max(0, Math.floor(count))
    : 0;
  try {
    if (normalized > 0) {
      if (typeof target.setAppBadge === "function") {
        await target.setAppBadge(normalized);
      }
    } else if (typeof target.clearAppBadge === "function") {
      await target.clearAppBadge();
    } else if (typeof target.setAppBadge === "function") {
      await target.setAppBadge(0);
    }
  } catch {
    // 部分環境不支援或未授權時靜默降級。
  }
}
