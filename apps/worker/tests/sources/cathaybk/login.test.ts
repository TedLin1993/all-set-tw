import { describe, expect, it, vi } from "vitest";
import {
  dismissCathaySystemMessageIfPresent,
  isCathayCaptchaRejected,
} from "../../../src/sources/cathaybk/connector";

type DismissPage = Parameters<typeof dismissCathaySystemMessageIfPresent>[0];

describe("國泰登入公告", () => {
  it("不點擊未知公告動作，也不讓公告無限循環", async () => {
    for (const label of ["立即啟用", "下一則"]) {
      const button = {
        click: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockResolvedValue(label),
      };
      const page = {
        waitForFunction: vi
          .fn()
          .mockResolvedValue({ jsonValue: async () => "shown" }),
        $: vi.fn().mockResolvedValue(button),
        waitForSelector: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockResolvedValue(undefined),
      };
      await expect(
        dismissCathaySystemMessageIfPresent(page as unknown as DismissPage),
      ).rejects.toThrow(
        label === "立即啟用"
          ? "Cathay system message action changed."
          : "Cathay system message list exceeded 20 notices.",
      );
      expect(button.click).toHaveBeenCalledTimes(label === "立即啟用" ? 0 : 20);
      expect(page.waitForSelector).not.toHaveBeenCalled();
      expect(page.evaluate).not.toHaveBeenCalled();
    }
  });
});

describe("國泰圖形驗證碼", () => {
  // 只有銀行明確回覆驗證碼錯誤（尚未送出帳密）才換圖重試；其他原因重試可能累積帳密錯誤。
  it.each([
    [[{ field: "ImageCheckCode", text: "圖形驗證碼輸入錯誤" }], true],
    [[{ field: "ImageCheckCode", text: "請輸入圖形驗證碼" }], false],
    [[{ field: "PasswordKeyin", text: "請輸入6至16位密碼英數混合" }], false],
    [[], false],
  ])("未送出登入時只有驗證碼錯誤可重試：%j", (messages, retryable) => {
    expect(isCathayCaptchaRejected(messages)).toBe(retryable);
  });
});
