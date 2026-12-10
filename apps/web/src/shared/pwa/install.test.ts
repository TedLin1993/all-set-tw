import { describe, expect, it } from "vitest";
import {
  detectInstallPlatform,
  isInstallBannerDismissed,
  isMobileOrTabletPlatform,
  markInstallBannerDismissed,
} from "./install";

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe("PWA 加入主畫面裝置偵測與關閉狀態", () => {
  it("正確區分手機／平板與桌面裝置", () => {
    expect(
      detectInstallPlatform(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
        5,
      ),
    ).toBe("ios-safari");

    // iPadOS 桌面版 UA 搭配觸控點數 > 1
    expect(
      detectInstallPlatform(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
        5,
      ),
    ).toBe("ios-safari");

    expect(
      detectInstallPlatform(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.0.0 Mobile/15E148 Safari/604.1",
        5,
      ),
    ).toBe("ios-other-browser");

    expect(
      detectInstallPlatform(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/14.0",
        5,
      ),
    ).toBe("ios-other-browser");

    expect(
      detectInstallPlatform(
        "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
        5,
      ),
    ).toBe("android");

    const desktop = detectInstallPlatform(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
      0,
    );
    expect(desktop).toBe("desktop");
    expect(isMobileOrTabletPlatform(desktop)).toBe(false);
    expect(isMobileOrTabletPlatform("ios-safari")).toBe(true);
    expect(isMobileOrTabletPlatform("android")).toBe(true);
  });

  it("關閉首頁提示後永久不再自動顯示", () => {
    const storage = createMemoryStorage();

    expect(isInstallBannerDismissed(storage)).toBe(false);
    markInstallBannerDismissed(storage);
    expect(isInstallBannerDismissed(storage)).toBe(true);
  });
});
