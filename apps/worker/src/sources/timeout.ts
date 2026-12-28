/**
 * 在期限內等待 action，逾時則拋出 onTimeout 建立的錯誤。逾時只停止等待，不會
 * 取消 action；需要真正停止時由呼叫端關閉頁面或瀏覽器。
 */
export async function withTimeout<T>(
  action: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Error,
): Promise<T> {
  // 逾時後才失敗的 action 已沒有人等待，避免 unhandled rejection。
  action.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      action,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(onTimeout()), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
