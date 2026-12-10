<script lang="ts">
  import {
    Check,
    Copy,
    Download,
    EllipsisVertical,
    Share,
    Smartphone,
    SquarePlus,
    X,
  } from "@lucide/svelte";
  import { Dialog } from "bits-ui";
  import Button from "@/shared/ui/Button.svelte";
  import { installState, triggerInstallAction } from "./install-state.svelte";

  let copyStatus = $state<"idle" | "copied" | "error">("idle");
  const currentUrl = $derived(
    typeof window === "undefined" ? "" : window.location.origin,
  );

  async function copyUrl() {
    if (!currentUrl) return;
    try {
      await navigator.clipboard.writeText(currentUrl);
      copyStatus = "copied";
    } catch {
      copyStatus = "error";
    }
  }
</script>

<Dialog.Root
  bind:open={installState.guideOpen}
  onOpenChange={(open) => {
    if (!open) copyStatus = "idle";
  }}
>
  <Dialog.Portal>
    <Dialog.Overlay class="fixed inset-0 z-[70] bg-inverse/45" />
    <Dialog.Content
      data-allow-auto-reload=""
      class="fixed inset-x-0 bottom-0 z-[70] flex max-h-[85dvh] flex-col overflow-hidden rounded-t-2xl border border-border bg-card text-card-foreground shadow-2xl outline-none md:inset-auto md:top-1/2 md:left-1/2 md:w-[calc(100%-3rem)] md:max-w-md md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-2xl"
    >
      <header
        class="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-3 md:px-5"
      >
        <div class="flex items-center gap-3">
          <span
            class="flex size-9 shrink-0 items-center justify-center rounded-xl bg-steel/10 text-steel"
          >
            <Smartphone aria-hidden="true" class="size-5" />
          </span>
          <div>
            <Dialog.Title level={2} class="text-base font-semibold">
              加入主畫面
            </Dialog.Title>
            <p class="mt-0.5 text-xs text-muted-foreground">
              全螢幕檢視、離線秒開、下拉重整與同步推播
            </p>
          </div>
        </div>
        <Dialog.Close
          aria-label="關閉加入主畫面教學"
          class="flex size-10 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
        >
          <X aria-hidden="true" class="size-5" />
        </Dialog.Close>
      </header>

      <div
        class="grid gap-4 overflow-y-auto px-4 py-5 pb-[max(env(safe-area-inset-bottom),1.25rem)] md:px-5"
      >
        {#if installState.platform === "ios-safari"}
          <ol class="grid gap-3 text-sm leading-6">
            <li class="flex items-start gap-3">
              <span
                class="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-steel/10 text-xs font-semibold text-steel"
                >1</span
              >
              <span class="min-w-0 flex-1">
                點擊 Safari 工具列的
                <strong class="inline-flex items-center gap-1 font-semibold">
                  <Share aria-hidden="true" class="size-4 text-steel" />分享
                </strong>
                圖示。
              </span>
            </li>
            <li class="flex items-start gap-3">
              <span
                class="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-steel/10 text-xs font-semibold text-steel"
                >2</span
              >
              <span class="min-w-0 flex-1">
                在選單中往下滑，點選
                <strong class="inline-flex items-center gap-1 font-semibold">
                  <SquarePlus
                    aria-hidden="true"
                    class="size-4 text-steel"
                  />加入主畫面
                </strong>
                。
              </span>
            </li>
            <li class="flex items-start gap-3">
              <span
                class="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-steel/10 text-xs font-semibold text-steel"
                >3</span
              >
              <span class="min-w-0 flex-1">
                點擊右上角<strong class="font-semibold">「新增」</strong
                >，之後直接從主畫面圖示開啟即可。
              </span>
            </li>
          </ol>
        {:else if installState.platform === "ios-other-browser"}
          <p class="text-sm leading-6 text-muted-foreground">
            iPhone 與 iPad 目前僅支援透過
            <strong class="font-semibold text-foreground">Safari</strong>
            加入主畫面並啟用推播通知。
          </p>
          <div
            class="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2"
          >
            <span class="min-w-0 truncate font-mono text-xs text-subtle">
              {currentUrl}
            </span>
            <Button size="sm" variant="outline" onclick={copyUrl}>
              {#if copyStatus === "copied"}
                <Check aria-hidden="true" class="size-4 text-moss" />已複製
              {:else}
                <Copy aria-hidden="true" class="size-4" />複製網址
              {/if}
            </Button>
          </div>
          {#if copyStatus === "error"}
            <p class="text-xs text-coral">
              無法自動複製，請手動複製瀏覽器網址列。
            </p>
          {/if}
          <ol class="grid gap-3 text-sm leading-6">
            <li class="flex items-start gap-3">
              <span
                class="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-steel/10 text-xs font-semibold text-steel"
                >1</span
              >
              <span class="min-w-0 flex-1">
                開啟 <strong class="font-semibold">Safari</strong> 並貼上上方網址。
              </span>
            </li>
            <li class="flex items-start gap-3">
              <span
                class="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-steel/10 text-xs font-semibold text-steel"
                >2</span
              >
              <span class="min-w-0 flex-1">
                點擊工具列的
                <strong class="inline-flex items-center gap-1 font-semibold">
                  <Share aria-hidden="true" class="size-4 text-steel" />分享
                </strong>
                →
                <strong class="inline-flex items-center gap-1 font-semibold">
                  <SquarePlus
                    aria-hidden="true"
                    class="size-4 text-steel"
                  />加入主畫面
                </strong>
                並按「新增」。
              </span>
            </li>
          </ol>
        {:else}
          {#if installState.canPrompt}
            <p class="text-sm leading-6 text-muted-foreground">
              直接安裝到主畫面，即可像原生 App 一樣全螢幕使用並接收同步通知。
            </p>
            <Button
              size="touch"
              variant="default"
              onclick={() => void triggerInstallAction()}
            >
              <Download aria-hidden="true" class="size-4" />立即安裝到主畫面
            </Button>
          {:else}
            <ol class="grid gap-3 text-sm leading-6">
              <li class="flex items-start gap-3">
                <span
                  class="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-steel/10 text-xs font-semibold text-steel"
                  >1</span
                >
                <span class="min-w-0 flex-1">
                  點擊瀏覽器右上角的選單圖示
                  <strong class="inline-flex items-center font-semibold">
                    <EllipsisVertical
                      aria-hidden="true"
                      class="size-4 text-steel"
                    />
                  </strong>
                  。
                </span>
              </li>
              <li class="flex items-start gap-3">
                <span
                  class="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-steel/10 text-xs font-semibold text-steel"
                  >2</span
                >
                <span class="min-w-0 flex-1">
                  選擇<strong class="font-semibold">「安裝應用程式」</strong
                  >或<strong class="font-semibold">「加到主畫面」</strong
                  >，並確認新增。
                </span>
              </li>
            </ol>
          {/if}
        {/if}
      </div>
    </Dialog.Content>
  </Dialog.Portal>
</Dialog.Root>
