<script lang="ts">
  import { ChevronRight, ExternalLink, Heart, Star, X } from "@lucide/svelte";
  import { Dialog } from "bits-ui";
  import { cn } from "@/shared/utils/cn";

  // 與「更新紀錄」並列，trigger 樣式沿用 ReleaseHistoryDialog。
  let {
    variant = "menu",
    class: className = "",
  }: {
    variant?: "sidebar" | "menu";
    class?: string;
  } = $props();

  const donateUrl = "https://tedlin1993.github.io/all-set-tw/sponsor/";
  const repositoryUrl = `https://github.com/${__BUILD_INFO__.repository}`;
  const triggerStyles = {
    sidebar:
      "w-full text-white/85 hover:bg-white/5 focus-visible:outline-white",
    menu: "text-ink hover:bg-ink/5 focus-visible:outline-steel",
  };
</script>

<Dialog.Root>
  <Dialog.Trigger
    class={cn(
      "flex min-h-11 max-w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2",
      triggerStyles[variant],
      className,
    )}
  >
    <span
      class={cn(
        "grid shrink-0 place-items-center",
        variant === "sidebar"
          ? "size-[22px]"
          : "size-9 rounded-lg bg-coral/10 text-coral",
      )}
    >
      <Heart aria-hidden="true" class="size-5 stroke-[1.8]" />
    </span>
    <span class="min-w-0 flex-1">
      <span class="block text-sm leading-5 font-semibold">支持這個專案</span>
      <span
        class={cn(
          "block truncate text-xs leading-4",
          variant === "sidebar" ? "text-white/65" : "text-subtle",
        )}
      >
        給個 Star 或贊助
      </span>
    </span>
    <ChevronRight aria-hidden="true" class="size-4 shrink-0 opacity-60" />
  </Dialog.Trigger>
  <Dialog.Portal>
    <Dialog.Overlay class="fixed inset-0 z-[70] bg-inverse/45" />
    <Dialog.Content
      data-allow-auto-reload=""
      class="fixed inset-x-0 bottom-0 z-[70] rounded-t-2xl border border-border bg-card px-4 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))] text-card-foreground shadow-2xl outline-none md:inset-auto md:top-1/2 md:left-1/2 md:w-[calc(100%-3rem)] md:max-w-md md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-2xl md:px-5 md:pb-5"
    >
      <header class="flex items-center justify-between gap-3">
        <Dialog.Title level={2} class="text-lg font-semibold">
          支持這個專案
        </Dialog.Title>
        <Dialog.Close
          aria-label="關閉"
          class="flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
        >
          <X aria-hidden="true" class="size-5" />
        </Dialog.Close>
      </header>
      <div class="mt-2 grid gap-3">
        <a
          href={repositoryUrl}
          target="_blank"
          rel="noreferrer"
          class="flex min-h-16 items-center gap-3 rounded-xl border border-border px-4 py-3 transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <span
            class="grid size-10 shrink-0 place-items-center rounded-xl bg-amber-500/10 text-amber-600"
          >
            <Star aria-hidden="true" class="size-5" />
          </span>
          <span class="min-w-0 flex-1">
            <span class="block font-semibold">到 GitHub 給個 Star</span>
            <span class="block text-sm text-muted-foreground"
              >免費支持，讓更多人看到這個專案</span
            >
          </span>
          <ExternalLink aria-hidden="true" class="size-4 shrink-0 opacity-60" />
        </a>
        <a
          href={donateUrl}
          target="_blank"
          rel="noreferrer"
          class="flex min-h-16 items-center gap-3 rounded-xl border border-border px-4 py-3 transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <span
            class="grid size-10 shrink-0 place-items-center rounded-xl bg-coral/10 text-coral"
          >
            <Heart aria-hidden="true" class="size-5" />
          </span>
          <span class="min-w-0 flex-1">
            <span class="block font-semibold">隨喜贊助</span>
            <span class="block text-sm text-muted-foreground"
              >透過綠界一次性贊助，NT$50 起</span
            >
          </span>
          <ExternalLink aria-hidden="true" class="size-4 shrink-0 opacity-60" />
        </a>
      </div>
    </Dialog.Content>
  </Dialog.Portal>
</Dialog.Root>
