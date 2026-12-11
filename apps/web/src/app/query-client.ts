import { QueryClient } from "@tanstack/svelte-query";
import { createQueryPersistence } from "./query-persistence";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      staleTime: 30_000,
      // Svelte Query 只在 observer 通知時更新元件持有的結果，而預設只在「讀過的欄位」變動時通知。
      // 條件式讀取（短路判斷、未渲染的分支）沒讀到的欄位變動後，元件會一直拿到舊值；
      // 例如離線冷啟動時 API 先失敗、快取才還原，總覽會停在錯誤頁直到重新掛載。
      notifyOnChangeProps: "all",
    },
  },
});

export const queryPersistence = createQueryPersistence(queryClient);
