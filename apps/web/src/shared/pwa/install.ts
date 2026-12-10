export type InstallPlatform =
  "ios-safari" | "ios-other-browser" | "android" | "desktop";

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{
    outcome: "accepted" | "dismissed";
    platform: string;
  }>;
  prompt: () => Promise<void>;
}

export const INSTALL_DISMISS_STORAGE_KEY =
  "taiwan-fin-hub-install-banner-dismissed";

const IOS_NON_SAFARI_PATTERN =
  /CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo|Line\/|FBAN|FBAV|Instagram|MicroMessenger|Threads/i;

export function detectInstallPlatform(
  userAgent: string,
  maxTouchPoints = 0,
): InstallPlatform {
  const isIos =
    /iphone|ipad|ipod/i.test(userAgent) ||
    (/macintosh/i.test(userAgent) && maxTouchPoints > 1);
  if (isIos) {
    const isSafari =
      /safari/i.test(userAgent) && !IOS_NON_SAFARI_PATTERN.test(userAgent);
    return isSafari ? "ios-safari" : "ios-other-browser";
  }
  if (/android/i.test(userAgent)) return "android";
  return "desktop";
}

export function isMobileOrTabletPlatform(platform: InstallPlatform): boolean {
  return platform !== "desktop";
}

export function isInstallBannerDismissed(
  storage: Pick<Storage, "getItem"> | null,
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(INSTALL_DISMISS_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function markInstallBannerDismissed(
  storage: Pick<Storage, "setItem"> | null,
): void {
  if (!storage) return;
  try {
    storage.setItem(INSTALL_DISMISS_STORAGE_KEY, "true");
  } catch {
    // 私密瀏覽等儲存受限環境略過，維持本次工作階段關閉。
  }
}
