/* 不用記帳 PWA service worker（App Shell 快取 + Web Push）。Keep this file root-scoped for the PWA. */
const APP_SHELL_CACHE = "all-set-app-shell-v1";
const ASSET_CACHE = "all-set-assets-v1";
const ACTIVE_CACHES = new Set([APP_SHELL_CACHE, ASSET_CACHE]);
const MAX_ASSET_ENTRIES = 120;
const CORE_SHELL_URLS = [
  "/",
  "/index.html",
  "/site.webmanifest",
  "/icon-192x192.png",
  "/icon-512x512.png",
];

function isCacheableResponse(response) {
  return (
    Boolean(response) &&
    response.ok &&
    response.type === "basic" &&
    !response.redirected
  );
}

function isBypassPath(pathname) {
  return (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    pathname.startsWith("/cdn-cgi/") ||
    pathname === "/version.json" ||
    pathname === "/sw.js" ||
    pathname.startsWith("/@vite/") ||
    pathname.startsWith("/@fs/") ||
    pathname.startsWith("/@id/") ||
    pathname.startsWith("/src/") ||
    pathname.startsWith("/node_modules/")
  );
}

function isStaticShellMeta(pathname) {
  return (
    pathname === "/site.webmanifest" ||
    pathname.startsWith("/favicon") ||
    pathname.startsWith("/icon-") ||
    pathname.startsWith("/apple-touch-icon") ||
    pathname.startsWith("/splash/")
  );
}

async function pruneCache(cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length <= maxEntries) return;
  const excess = keys.slice(0, keys.length - maxEntries);
  await Promise.all(excess.map((request) => cache.delete(request)));
}

async function safeCachePut(cache, key, response) {
  try {
    await cache.put(key, response);
  } catch {
    // 儲存空間不足（QuotaExceededError）等快取寫入失敗時靜默略過，不影響已成功的網路回應。
  }
}

async function networkFirstNavigation(request) {
  const cache = await caches.open(APP_SHELL_CACHE);
  let response;
  try {
    response = await fetch(request);
  } catch (error) {
    const cached =
      (await cache.match("/index.html")) || (await cache.match("/"));
    if (cached) return cached;
    throw error;
  }

  const contentType = response.headers.get("content-type") || "";
  if (isCacheableResponse(response) && contentType.includes("text/html")) {
    await safeCachePut(cache, "/index.html", response.clone());
  }
  return response;
}

async function cacheFirstAsset(request) {
  const cache = await caches.open(ASSET_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;

  const response = await fetch(request);
  if (isCacheableResponse(response)) {
    await safeCachePut(cache, request, response.clone());
    void pruneCache(ASSET_CACHE, MAX_ASSET_ENTRIES).catch(() => {});
  }
  return response;
}

async function staleWhileRevalidateShell(request) {
  const cache = await caches.open(APP_SHELL_CACHE);
  const cached = await cache.match(request);
  const networkPromise = fetch(request)
    .then(async (response) => {
      if (isCacheableResponse(response)) {
        await safeCachePut(cache, request, response.clone());
      }
      return response;
    })
    .catch(() => undefined);

  if (cached) return cached;
  const response = await networkPromise;
  if (response) return response;
  return fetch(request);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(APP_SHELL_CACHE)
      .then((cache) =>
        Promise.all(
          CORE_SHELL_URLS.map(async (url) => {
            try {
              // 已有離線 HTML 快取時不於背景安裝階段覆寫，避免新版 HTML 參照尚未快取的新入口資產；
              // 待實際載入新版頁面時再由 networkFirstNavigation 連同對應資產一併更新。
              if (
                (url === "/" || url === "/index.html") &&
                (await cache.match(url))
              ) {
                return;
              }
              const response = await fetch(url, { cache: "no-cache" });
              if (isCacheableResponse(response)) {
                await safeCachePut(cache, url, response);
              }
            } catch {
              // 離線或尚在開發伺服器時略過預快取失敗，避免阻擋安裝。
            }
          }),
        ),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) =>
                (key.startsWith("all-set-app-shell-") ||
                  key.startsWith("all-set-assets-")) &&
                !ACTIVE_CACHES.has(key),
            )
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isBypassPath(url.pathname)) return;

  if (
    request.mode === "navigate" ||
    url.pathname === "/" ||
    url.pathname === "/index.html"
  ) {
    event.respondWith(networkFirstNavigation(request));
    return;
  }

  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(cacheFirstAsset(request));
    return;
  }

  if (isStaticShellMeta(url.pathname)) {
    event.respondWith(staleWhileRevalidateShell(request));
  }
});

self.addEventListener("push", (event) => {
  const fallback = {
    title: "不用記帳",
    body: "同步狀態已更新。",
    url: "/#/overview",
    tag: "sync-status",
  };
  let data = fallback;
  try {
    data = event.data ? { ...fallback, ...event.data.json() } : fallback;
  } catch {
    data = fallback;
  }

  const tasks = [
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: "/icon-192x192.png",
      badge: "/icon-192x192.png",
      tag: data.tag,
      // iOS PWA notifications remain visible, but do not play a sound or vibrate.
      silent: true,
      data: { url: data.url },
    }),
  ];
  if (typeof data.badgeCount === "number" && Number.isFinite(data.badgeCount)) {
    const count = Math.max(0, Math.floor(data.badgeCount));
    if (count > 0 && typeof self.navigator?.setAppBadge === "function") {
      tasks.push(self.navigator.setAppBadge(count).catch(() => {}));
    } else if (
      count === 0 &&
      typeof self.navigator?.clearAppBadge === "function"
    ) {
      tasks.push(self.navigator.clearAppBadge().catch(() => {}));
    }
  }
  event.waitUntil(Promise.all(tasks));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = new URL(
    event.notification.data?.url || "/#/overview",
    self.location.origin,
  ).href;
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clients) => {
        const existing = clients.find((client) =>
          client.url.startsWith(self.location.origin),
        );
        if (existing && "focus" in existing) {
          return existing.focus().then(() => {
            if ("navigate" in existing) return existing.navigate(targetUrl);
            return undefined;
          });
        }
        return self.clients.openWindow(targetUrl);
      }),
  );
});
