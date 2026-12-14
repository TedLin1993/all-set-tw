<script lang="ts">
  import { ChevronDown, X } from "@lucide/svelte";
  import Button from "@/shared/ui/Button.svelte";
  import Input from "@/shared/ui/Input.svelte";

  let {
    minAmount,
    maxAmount,
    apply,
  }: {
    minAmount?: number;
    maxAmount?: number;
    apply: (min?: number, max?: number) => void;
  } = $props();
  let dialog: HTMLDialogElement;
  let min = $state<number>();
  let max = $state<number>();
  const invalid = $derived(min != null && max != null && min > max);
  const active = $derived(minAmount != null || maxAmount != null);

  function open(event: MouseEvent) {
    min = minAmount;
    max = maxAmount;
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    dialog.style.setProperty(
      "--anchor-right",
      window.innerWidth - rect.right + "px",
    );
    dialog.style.setProperty("--anchor-top", rect.bottom + 8 + "px");
    dialog.showModal();
  }
</script>

<Button
  variant="outline"
  class="h-12 gap-1 px-2 sm:px-4"
  aria-haspopup="dialog"
  onclick={open}
>
  金額{#if active}<span class="size-2 rounded-full bg-steel"
    ></span>{:else}<ChevronDown />{/if}
</Button>
<dialog
  bind:this={dialog}
  aria-label="金額範圍"
  class="fixed inset-x-0 bottom-0 top-auto m-0 max-h-[85dvh] w-full max-w-none rounded-t-2xl bg-card text-ink shadow-xl backdrop:bg-inverse/40 md:bottom-auto md:left-auto md:right-[var(--anchor-right)] md:top-[min(var(--anchor-top),calc(100dvh-22rem))] md:w-96 md:rounded-xl md:backdrop:bg-transparent"
  onpointerdown={(event) => {
    if (event.target === dialog) dialog.close();
  }}
>
  <form
    class="grid gap-4 p-5 pb-8 md:pb-5"
    onsubmit={(event) => {
      event.preventDefault();
      if (invalid) return;
      dialog.close();
      apply(min, max);
    }}
  >
    <div class="flex items-center justify-between">
      <h2 class="text-lg font-semibold">金額範圍（新台幣）</h2>
      <Button
        variant="ghost"
        size="icon"
        aria-label="關閉金額篩選"
        onclick={() => dialog.close()}><X /></Button
      >
    </div>
    <div class="grid grid-cols-2 gap-3">
      <label class="grid min-w-0 gap-1 text-caption text-subtle"
        >最低金額
        <Input
          type="number"
          min="0"
          step="any"
          inputmode="decimal"
          placeholder="不限"
          class="h-11 min-w-0 text-ink"
          bind:value={min}
        />
      </label>
      <label class="grid min-w-0 gap-1 text-caption text-subtle"
        >最高金額
        <Input
          type="number"
          min="0"
          step="any"
          inputmode="decimal"
          placeholder="不限"
          class="h-11 min-w-0 text-ink"
          bind:value={max}
        />
      </label>
    </div>
    {#if invalid}<p role="alert" class="text-sm text-coral">
        最低金額不得高於最高金額。
      </p>{/if}
    <div class="flex flex-wrap gap-2">
      {#each [1000, 5000, 10000] as amount}
        <button
          type="button"
          class="min-h-11 rounded-full bg-paper px-3 text-caption aria-pressed:bg-steel/10 aria-pressed:text-steel"
          aria-pressed={min === amount && max == null}
          onclick={() => {
            min = amount;
            max = undefined;
          }}>{amount.toLocaleString("zh-TW")} 以上</button
        >
      {/each}
    </div>
    <p class="text-caption text-subtle">
      收入與支出都以正數篩選。外幣依目前匯率換算，無法換算時略過。
    </p>
    <div class="flex justify-end gap-2">
      <Button
        variant="ghost"
        onclick={() => {
          dialog.close();
          apply();
        }}>清除</Button
      >
      <Button type="submit" disabled={invalid}>套用</Button>
    </div>
  </form>
</dialog>
