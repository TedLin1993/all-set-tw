import { TimeoutError } from "@cloudflare/puppeteer";
import { describe, expect, it, vi } from "vitest";
import {
  dismissCathaySystemMessageIfPresent,
  isCathayCaptchaRejected,
} from "../../../src/sources/cathaybk/connector";

type DismissPage = Parameters<typeof dismissCathaySystemMessageIfPresent>[0];

function noticePage(
  labels: string[],
  visibility: "shown" | "absent" | "fading" = "shown",
) {
  const buttons = labels.map((label) => ({
    click: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValue(label),
  }));
  let current = 0;
  const page = {
    // 公告動畫結束前不能點擊：動畫未結束時 waitForFunction 會逾時。
    waitForFunction: vi.fn(async () => {
      if (visibility === "fading") throw new TimeoutError("公告動畫尚未結束");
      return { jsonValue: async () => visibility };
    }),
    $: vi.fn(async () => buttons[current++] ?? null),
    waitForSelector: vi.fn(async () => {
      if (current !== buttons.length) throw new Error("公告尚未讀完");
    }),
    evaluate: vi.fn().mockResolvedValue(undefined),
  };
  return { page, buttons };
}

describe("國泰登入公告", () => {
  it.each([[], ["我知道了"], ["下一則", "下一則", "我知道了"]])(
    "讀完公告後才繼續登入：%j",
    async (...labels: string[]) => {
      const { page, buttons } = noticePage(
        labels,
        labels.length ? "shown" : "absent",
      );
      await expect(
        dismissCathaySystemMessageIfPresent(page as unknown as DismissPage),
      ).resolves.toBe(buttons.length > 0);
      for (const button of buttons) expect(button.click).toHaveBeenCalledOnce();
      expect(page.waitForSelector).toHaveBeenCalledTimes(
        buttons.length ? 2 : 0,
      );
      // 關掉後記下旗標，同一頁的下一次檢查不再等公告出現。
      expect(page.evaluate).toHaveBeenCalledTimes(buttons.length ? 1 : 0);
    },
  );

  it("遮罩暫時擋住公告時可再點，等遮罩消失才完成", async () => {
    const { page, buttons } = noticePage(["我知道了"]);
    const click = buttons[0]!.click;
    click.mockRejectedValueOnce(
      new Error("Node is covered by <div> at the click point"),
    );
    await expect(
      dismissCathaySystemMessageIfPresent(page as unknown as DismissPage),
    ).resolves.toBe(true);
    expect(click).toHaveBeenCalledTimes(2);
    expect(page.waitForSelector).toHaveBeenCalledWith(
      ".modal-backdrop",
      expect.objectContaining({ hidden: true }),
    );
  });

  it("無法確認點擊結果時不重試", async () => {
    const { page, buttons } = noticePage(["我知道了"]);
    const click = buttons[0]!.click;
    click.mockRejectedValueOnce(new TimeoutError("逾時"));
    await expect(
      dismissCathaySystemMessageIfPresent(page as unknown as DismissPage),
    ).rejects.toThrow("逾時");
    expect(click).toHaveBeenCalledOnce();
  });

  it("公告動畫結束前不點擊", async () => {
    const { page, buttons } = noticePage(["下一則", "我知道了"], "fading");
    await expect(
      dismissCathaySystemMessageIfPresent(page as unknown as DismissPage),
    ).resolves.toBe(false);
    expect(page.$).not.toHaveBeenCalled();
    for (const button of buttons) expect(button.click).not.toHaveBeenCalled();
  });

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
