<script lang="ts">
  import {
    ChevronDown,
    ChevronRight,
    Coffee,
    ExternalLink,
    NotebookText,
    Sparkles,
    Star,
    X,
  } from "@lucide/svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { Dialog } from "bits-ui";
  import {
    currentVersion,
    upstreamFileUrl,
    type Release,
  } from "@/data/releases/queries";
  import { queryKeys } from "@/shared/api/query-keys";
  import { cn } from "@/shared/utils/cn";
  import { cloudflareUpdateTarget } from "../model/release-update";

  let {
    history,
    variant = "menu",
    class: className = "",
  }: {
    history: Release[];
    variant?: "sidebar" | "menu" | "banner";
    class?: string;
  } = $props();

  const queryClient = useQueryClient();
  const donateUrl = "https://tedlin1993.github.io/all-set-tw/sponsor/";
  const repositoryUrl = `https://github.com/${__BUILD_INFO__.repository}`;
  const pageSize = 5;
  let visibleCount = $state(pageSize);
  const newVersion = $derived(
    history[0].version === currentVersion ? undefined : history[0].version,
  );
  const updateMethod = __BUILD_INFO__.updateMethod;
  const triggerStyles = {
    sidebar:
      "w-full border border-transparent text-white/85 hover:bg-white/5 focus-visible:outline-white data-[update-available]:border-cyan-200/25 data-[update-available]:bg-cyan-200/10 data-[update-available]:text-white data-[update-available]:hover:bg-cyan-200/15",
    menu: "text-ink hover:bg-ink/5 focus-visible:outline-steel data-[update-available]:bg-accent data-[update-available]:text-accent-foreground data-[update-available]:hover:bg-accent/80",
  };
</script>

<Dialog.Root
  onOpenChange={(open) => {
    if (!open) return;
    visibleCount = pageSize;
    // 上游紀錄平時快取六小時；開啟時重新查詢，剛發布的版本才會立即出現。
    void queryClient.invalidateQueries({ queryKey: queryKeys.releases });
  }}
>
  {#if variant === "banner"}
    <Dialog.Trigger
      class="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-xl pl-3 text-sm hover:bg-steel/5 focus-visible:outline-2 focus-visible:outline-ring"
    >
      <Sparkles aria-hidden="true" class="size-4 shrink-0" />
      <span class="truncate font-semibold">有新版本 v{newVersion}</span>
      <span class="ml-auto flex shrink-0 items-center gap-0.5 font-medium"
        >查看更新<ChevronRight aria-hidden="true" class="size-4" /></span
      >
    </Dialog.Trigger>
  {:else}
    <Dialog.Trigger
      data-update-available={newVersion ? "" : undefined}
      class={cn(
        "group flex min-h-11 max-w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2",
        triggerStyles[variant],
        className,
      )}
    >
      <span
        class={cn(
          "grid shrink-0 place-items-center",
          variant === "sidebar"
            ? "size-[22px] group-data-[update-available]:text-cyan-100"
            : "size-9 rounded-lg bg-steel/10 text-steel group-data-[update-available]:text-accent-foreground",
        )}
      >
        <NotebookText aria-hidden="true" class="size-5 stroke-[1.8]" />
      </span>
      <span class="min-w-0 flex-1">
        <span class="block text-sm leading-5 font-semibold">更新紀錄</span>
        <span
          class={cn(
            "block truncate text-xs leading-4 tabular-nums",
            variant === "sidebar"
              ? "text-white/65 group-data-[update-available]:text-cyan-100"
              : "text-subtle group-data-[update-available]:text-accent-foreground",
          )}
        >
          {newVersion ? `新版 v${newVersion}` : `目前版本 v${currentVersion}`}
        </span>
      </span>
      <ChevronRight aria-hidden="true" class="size-4 shrink-0 opacity-60" />
    </Dialog.Trigger>
  {/if}
  <Dialog.Portal>
    <Dialog.Overlay class="fixed inset-0 z-[70] bg-inverse/45" />
    <Dialog.Content
      data-allow-auto-reload=""
      class="fixed inset-x-0 bottom-0 z-[70] flex h-[90dvh] flex-col overflow-hidden rounded-t-2xl border border-border bg-card text-card-foreground shadow-2xl outline-none md:inset-auto md:top-1/2 md:left-1/2 md:h-auto md:max-h-[80dvh] md:w-[calc(100%-3rem)] md:max-w-xl md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-2xl"
    >
      <header
        class="flex shrink-0 items-center gap-3 border-b border-border px-4 py-3 md:px-6"
      >
        <span
          class="grid size-10 shrink-0 place-items-center rounded-xl bg-steel/10 text-steel"
        >
          <NotebookText aria-hidden="true" class="size-5" />
        </span>
        <div class="flex-1">
          <Dialog.Title level={2} class="text-lg font-semibold">
            更新紀錄
          </Dialog.Title>
          <p class="mt-0.5 text-xs text-muted-foreground">
            目前版本 v{currentVersion}
          </p>
        </div>
        <Dialog.Close
          aria-label="關閉更新紀錄"
          class="flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
        >
          <X aria-hidden="true" class="size-5" />
        </Dialog.Close>
      </header>
      <div class="min-h-0 overflow-y-auto overscroll-contain">
        {#if newVersion && updateMethod === "cloudflare"}
          {@const target = cloudflareUpdateTarget(
            window.location.hostname,
            __BUILD_INFO__,
          )}
          <section
            aria-label="更新版本"
            class="border-b border-border bg-steel/5 px-4 py-3 md:px-6"
          >
            <p class="text-sm font-semibold">可更新至 v{newVersion}</p>
            <p class="mt-1 text-sm leading-6 text-muted-foreground">
              {#if target.page === "workers"}
                選擇你的 Worker，開啟 Deployments → View build history。
              {/if}
              {#if target.page === "details"}
                在 Build Details 按
              {:else}
                在最近一次正式分支的 build 右側點 ⋯，選擇
              {/if}
              <strong class="font-semibold text-foreground">Retry build</strong
              >。 建置成功後，回到此頁會自動更新。
            </p>
            <a
              href={target.url}
              target="_blank"
              rel="noreferrer"
              class="mt-3 inline-flex min-h-11 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground shadow-xs transition-colors hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >{target.page === "details"
                ? "前往 Cloudflare 更新"
                : "查看 Cloudflare 建置紀錄"}<ExternalLink
                aria-hidden="true"
                class="size-4"
              /></a
            >
            <details class="mt-2 text-sm text-muted-foreground">
              <summary class="cursor-pointer">找不到 Retry build？</summary>
              <p class="mt-1 leading-6">
                Cloudflare 保留建置紀錄 90 天，首次一鍵部署也可能無法重試。可到
                Deployments → View build history
                選其他正式分支的建置。若沒有可重試的紀錄，在部署用 GitHub
                repository 的正式分支提交一筆小修改（例如在 README
                加一行文字），即可觸發新建置。
              </p>
            </details>
          </section>
        {:else if newVersion && updateMethod === "repository"}
          <p
            class="border-b border-border bg-steel/5 px-4 py-3 text-sm leading-6 text-muted-foreground md:px-6"
          >
            此部署由 GitHub repository 管理版本，請從 GitHub 更新。
          </p>
        {/if}
        <ol role="list" class="px-4 py-2 md:px-6">
          {#each history.slice(0, visibleCount) as release, index (release.version)}
            <li
              class="relative pl-5 before:absolute before:top-0 before:bottom-0 before:left-1 before:w-px before:bg-border first:before:top-7 last:before:bottom-auto last:before:h-7 only:before:hidden"
            >
              <span
                aria-hidden="true"
                class={cn(
                  "absolute top-7 left-1 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-4 ring-card",
                  index === 0 ? "bg-steel ring-steel/15" : "bg-border",
                )}
              ></span>
              <details class="group" open={index === 0}>
                <summary
                  class="flex min-h-14 cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-2 py-2 hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2 [&::-webkit-details-marker]:hidden"
                >
                  <span class="font-semibold tabular-nums group-open:text-steel"
                    >v{release.version}</span
                  >
                  {#if release.version === currentVersion}
                    <span
                      class="rounded-full bg-steel/10 px-2 py-0.5 text-xs font-medium text-steel"
                      >目前版本</span
                    >
                  {:else if release.version === newVersion}
                    <span
                      class="rounded-full bg-accent px-2 py-0.5 text-xs font-semibold text-accent-foreground"
                      >新版</span
                    >
                  {/if}
                  <time
                    class="ml-auto text-xs tabular-nums md:text-sm text-muted-foreground"
                    datetime={release.date}>{release.date}</time
                  >
                  <ChevronDown
                    aria-hidden="true"
                    class="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180 motion-reduce:transition-none"
                  />
                </summary>
                <ul
                  class="list-disc space-y-2 rounded-xl bg-muted/50 py-3 pr-4 pl-8 text-sm leading-6 wrap-break-word marker:text-steel"
                >
                  {#each release.changes as change, changeIndex (changeIndex)}
                    <li>
                      {change}
                      {#each release.images?.filter((image) => image.change === changeIndex) ?? [] as image}
                        <img
                          src={upstreamFileUrl(image.src)}
                          alt={image.alt}
                          loading="lazy"
                          referrerpolicy="no-referrer"
                          class="mt-2 mb-1 w-full rounded-lg border border-border"
                        />
                      {/each}
                    </li>
                  {/each}
                </ul>
              </details>
            </li>
          {/each}
        </ol>
        {#if visibleCount < history.length}
          <button
            type="button"
            class="mx-auto mb-2 flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg px-4 text-sm font-medium text-steel hover:bg-steel/5 focus-visible:outline-2 focus-visible:outline-ring"
            onclick={() => (visibleCount += pageSize)}
          >
            顯示更早版本
            <ChevronDown aria-hidden="true" class="size-4" />
          </button>
        {/if}
      </div>
      <footer
        class="flex shrink-0 flex-wrap items-center justify-center gap-x-2 border-t border-border px-3 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom))] text-sm"
      >
        <span class="py-1 text-muted-foreground">喜歡這次的更新嗎？</span>
        <div class="flex flex-wrap items-center justify-center gap-x-2">
          <a
            href={repositoryUrl}
            target="_blank"
            rel="noreferrer"
            class="inline-flex min-h-11 items-center gap-1.5 rounded-md px-2 font-semibold text-ink underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            <Star aria-hidden="true" class="size-4" />
            GitHub Star
          </a>
          <a
            href={donateUrl}
            target="_blank"
            rel="noreferrer"
            class="inline-flex min-h-11 items-center gap-1.5 rounded-md px-2 font-semibold text-[#9b431e] dark:text-coral underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            <Coffee aria-hidden="true" class="size-4" />
            請我喝杯咖啡
          </a>
        </div>
      </footer>
    </Dialog.Content>
  </Dialog.Portal>
</Dialog.Root>
