import { z } from "zod";

/** 新光銀行已停止服務、不再同步；保留設定格式，既有的加密設定才能讀取與解除連結。 */
export const skbankConfigSchema = z.object({
  nationalId: z.string().min(1).max(32).optional(),
  alias: z.string().min(1).max(128).optional(),
  password: z.string().min(1).max(128).optional(),
  // 沿用 Zod 3 的 UUID-like 格式，保留既有裝置識別碼。
  deviceId: z.guid().optional(),
});
