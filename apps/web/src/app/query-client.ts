import { QueryClient } from "@tanstack/svelte-query";
import { createQueryPersistence } from "./query-persistence";

export const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
});

export const queryPersistence = createQueryPersistence(queryClient);
