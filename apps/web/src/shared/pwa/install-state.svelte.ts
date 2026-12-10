import { isStandalonePwa } from "./detection";
import {
  detectInstallPlatform,
  isInstallBannerDismissed,
  isMobileOrTabletPlatform,
  markInstallBannerDismissed,
  type BeforeInstallPromptEvent,
  type InstallPlatform,
} from "./install";

export const installState = $state<{
  platform: InstallPlatform;
  installed: boolean;
  dismissed: boolean;
  canPrompt: boolean;
  guideOpen: boolean;
}>({
  platform: "desktop",
  installed: false,
  dismissed: false,
  canPrompt: false,
  guideOpen: false,
});

let initialized = false;
let deferredPrompt: BeforeInstallPromptEvent | null = null;

function safeLocalStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function canOfferInstallGuide(): boolean {
  return (
    !installState.installed && isMobileOrTabletPlatform(installState.platform)
  );
}

export function initInstallPrompt() {
  if (initialized || typeof window === "undefined") return;
  initialized = true;

  const platform = detectInstallPlatform(
    navigator.userAgent,
    navigator.maxTouchPoints ?? 0,
  );
  installState.platform = platform;
  installState.installed = isStandalonePwa();
  installState.dismissed = isInstallBannerDismissed(safeLocalStorage());

  if (!isMobileOrTabletPlatform(platform)) return;

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    installState.canPrompt = true;
  });

  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    installState.canPrompt = false;
    installState.installed = true;
    installState.guideOpen = false;
  });

  if (typeof window.matchMedia === "function") {
    window
      .matchMedia("(display-mode: standalone)")
      .addEventListener("change", (event) => {
        if (event.matches) {
          installState.installed = true;
          installState.guideOpen = false;
        }
      });
  }
}

export async function triggerInstallAction(): Promise<
  "accepted" | "dismissed" | "guide"
> {
  if (!deferredPrompt) {
    installState.guideOpen = true;
    return "guide";
  }

  const promptEvent = deferredPrompt;
  deferredPrompt = null;
  installState.canPrompt = false;
  try {
    await promptEvent.prompt();
    const { outcome } = await promptEvent.userChoice;
    if (outcome === "accepted") {
      installState.installed = true;
      installState.guideOpen = false;
      return "accepted";
    }
    return "dismissed";
  } catch {
    installState.guideOpen = true;
    return "guide";
  }
}

export function openInstallGuide() {
  installState.guideOpen = true;
}

export function dismissInstallBanner() {
  installState.dismissed = true;
  markInstallBannerDismissed(safeLocalStorage());
}
