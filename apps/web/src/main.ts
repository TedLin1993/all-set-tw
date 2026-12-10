import { mount } from "svelte";
import App from "./app/App.svelte";
import { queryPersistence } from "./app/query-client";
import { isStandalonePwa } from "./shared/pwa/detection";
import { initInstallPrompt } from "./shared/pwa/install-state.svelte";
import { registerPushServiceWorker } from "./shared/pwa/push";
import { initTheme } from "./shared/theme/theme-state.svelte";

document.documentElement.classList.toggle("is-standalone", isStandalonePwa());
initTheme();
initInstallPrompt();
queryPersistence.start();

if ("serviceWorker" in navigator) {
  void registerPushServiceWorker().catch((error) =>
    console.warn("[pwa] service worker registration failed", error),
  );
}

const target = document.getElementById("root");
if (!target) throw new Error("Missing #root element");
mount(App, { target });
