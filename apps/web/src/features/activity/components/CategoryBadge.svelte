<script lang="ts">
  import { Sparkles } from "@lucide/svelte";
  import Badge from "@/shared/ui/Badge.svelte";
  import { cn } from "@/shared/utils/cn";
  import { activityCategoryColor } from "../model/chart";

  let {
    label,
    categoryId,
    ai = false,
    plain = false,
    class: className = "",
  }: {
    label: string;
    categoryId: string | undefined;
    ai?: boolean;
    /** 列表用：只有色點與文字，不加底色。 */
    plain?: boolean;
    class?: string;
  } = $props();
</script>

{#snippet content()}
  <span
    aria-hidden="true"
    class={`shrink-0 rounded-full ${plain ? "size-[7px]" : "size-1.5"}`}
    style={`background-color:${activityCategoryColor(categoryId)}`}
  ></span><span class="truncate" title={ai ? `${label}（AI 自動分類）` : label}
    >{label}</span
  >{#if ai}<span
      class="inline-flex shrink-0 items-center text-subtle"
      title="AI 自動分類"
    >
      <Sparkles aria-label="AI 自動分類" class="size-3" />
    </span>{/if}
{/snippet}

{#if plain}
  <span
    class={cn(
      "inline-flex min-w-0 max-w-full items-center gap-1.5 text-ink",
      className,
    )}>{@render content()}</span
  >
{:else}
  <Badge
    variant="secondary"
    class={cn("min-w-0 max-w-full gap-1.5 pl-2", className)}
    >{@render content()}</Badge
  >
{/if}
