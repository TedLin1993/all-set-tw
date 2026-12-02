<script lang="ts">
  import { Sparkles } from "@lucide/svelte";
  import Badge from "@/shared/ui/Badge.svelte";
  import { cn } from "@/shared/utils/cn";
  import { activityCategoryColor } from "../model/chart";

  let {
    label,
    categoryId,
    ai = false,
    class: className = "",
  }: {
    label: string;
    categoryId: string | undefined;
    ai?: boolean;
    class?: string;
  } = $props();
</script>

<Badge
  variant="secondary"
  class={cn("min-w-0 max-w-full gap-1.5 pl-2", className)}
  ><span
    aria-hidden="true"
    class="size-1.5 shrink-0 rounded-full"
    style={`background-color:${activityCategoryColor(categoryId)}`}
  ></span><span class="truncate" title={ai ? `${label}（AI 自動分類）` : label}
    >{label}</span
  >{#if ai}<span
      class="inline-flex shrink-0 items-center text-subtle"
      title="AI 自動分類"
    >
      <Sparkles aria-label="AI 自動分類" class="size-3" />
    </span>{/if}</Badge
>
