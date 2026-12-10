import type { Action } from "svelte/action";

export interface PullToRefreshOptions {
  enabled?: boolean;
  /** 取得目前捲動位置（px）；預設讀取目標節點或文件的 scrollTop。 */
  getScrollTop?: () => number;
  /** 啟用時避開左緣 40px，避免與側滑返回手勢衝突。 */
  avoidLeftEdge?: boolean;
  /** 拉動中回報阻尼後的下拉距離與是否達到放開更新門檻。 */
  onPull: (distance: number, ready: boolean) => void;
  /** 放開且達到更新門檻時觸發。 */
  onRefresh: () => void | Promise<void>;
}

const LEFT_EDGE_WIDTH = 40;
const DRAG_START_DISTANCE = 10;
const TRIGGER_THRESHOLD = 64;
const MAX_PULL_DISTANCE = 108;

function hasScrolledInnerContainer(
  target: EventTarget | null,
  boundary: HTMLElement,
): boolean {
  if (!(target instanceof Element)) return false;
  let current: Element | null = target;
  while (current && current !== boundary && current !== document.body) {
    if (
      current instanceof HTMLElement &&
      current.scrollTop > 0 &&
      current.scrollHeight > current.clientHeight
    ) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function isInteractiveOverlayTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      '[role="dialog"], [role="alertdialog"], [data-slot="chart"], [data-no-pull-refresh], input, textarea, select',
    ),
  );
}

export const pullToRefresh: Action<HTMLElement, PullToRefreshOptions> = (
  node,
  initialOptions,
) => {
  let options = initialOptions;
  let start:
    { identifier: number; clientX: number; clientY: number } | undefined;
  let pulling = false;
  let pullDistance = 0;
  let wasReady = false;
  let refreshing = false;

  function currentScrollTop(): number {
    if (options.getScrollTop) return options.getScrollTop();
    return node.scrollTop;
  }

  function reset(notify = true) {
    const wasPulling = pulling || pullDistance > 0;
    start = undefined;
    pulling = false;
    pullDistance = 0;
    wasReady = false;
    if (notify && wasPulling) options.onPull(0, false);
  }

  function findTouch(touches: TouchList) {
    if (!start) return;
    return Array.from(touches).find(
      (touch) => touch.identifier === start?.identifier,
    );
  }

  function handleTouchStart(event: TouchEvent) {
    if (options.enabled === false || refreshing || event.touches.length !== 1) {
      reset();
      return;
    }
    if (currentScrollTop() > 0) {
      reset();
      return;
    }
    if (
      isInteractiveOverlayTarget(event.target) ||
      hasScrolledInnerContainer(event.target, node)
    ) {
      reset();
      return;
    }

    const touch = event.touches[0];
    if (!touch) return;
    if (options.avoidLeftEdge && touch.clientX <= LEFT_EDGE_WIDTH) {
      reset();
      return;
    }

    start = {
      identifier: touch.identifier,
      clientX: touch.clientX,
      clientY: touch.clientY,
    };
  }

  function handleTouchMove(event: TouchEvent) {
    const touch = findTouch(event.touches);
    if (!start || !touch) return;

    const dy = touch.clientY - start.clientY;
    const dx = Math.abs(touch.clientX - start.clientX);

    if (!pulling) {
      if (dy < -DRAG_START_DISTANCE || dx > DRAG_START_DISTANCE) {
        start = undefined;
        return;
      }
      if (
        dy > DRAG_START_DISTANCE &&
        dy > dx * 1.25 &&
        currentScrollTop() <= 0
      ) {
        pulling = true;
      } else {
        return;
      }
    }

    if (dy <= 0) {
      pullDistance = 0;
      wasReady = false;
      options.onPull(0, false);
      return;
    }

    event.preventDefault();
    pullDistance = Math.round(MAX_PULL_DISTANCE * (1 - Math.exp(-dy / 180)));
    const ready = pullDistance >= TRIGGER_THRESHOLD;
    if (ready && !wasReady) {
      try {
        navigator.vibrate?.(10);
      } catch {
        // 部分瀏覽器未允許震動時靜默略過。
      }
    }
    wasReady = ready;
    options.onPull(pullDistance, ready);
  }

  function handleTouchEnd(event: TouchEvent) {
    const touch = findTouch(event.changedTouches);
    if (!start || !touch) return;

    const shouldRefresh = pulling && pullDistance >= TRIGGER_THRESHOLD;
    if (!shouldRefresh) {
      reset();
      return;
    }

    start = undefined;
    pulling = false;
    pullDistance = 0;
    wasReady = false;
    refreshing = true;
    void Promise.resolve(options.onRefresh()).finally(() => {
      refreshing = false;
    });
  }

  function handleTouchCancel() {
    reset();
  }

  node.addEventListener("touchstart", handleTouchStart, { passive: true });
  node.addEventListener("touchmove", handleTouchMove, { passive: false });
  node.addEventListener("touchend", handleTouchEnd, { passive: true });
  node.addEventListener("touchcancel", handleTouchCancel, { passive: true });

  return {
    update(nextOptions) {
      options = nextOptions;
      if (options.enabled === false) reset();
    },
    destroy() {
      node.removeEventListener("touchstart", handleTouchStart);
      node.removeEventListener("touchmove", handleTouchMove);
      node.removeEventListener("touchend", handleTouchEnd);
      node.removeEventListener("touchcancel", handleTouchCancel);
    },
  };
};
