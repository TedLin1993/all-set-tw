import { describe, expect, it } from "vitest";
import { z } from "zod";
import { syncFailureInput } from "../../src/features/sync/error-response";
import {
  fieldFailure,
  schemaFailure,
  unexpectedErrorDetail,
  valueShape,
} from "../../src/sources/format-error";

describe("格式錯誤的診斷說明", () => {
  it("字串只輸出去識別的字元形狀", () => {
    expect(valueShape("2026/09/01")).toBe('"9999/99/99"');
    expect(valueShape("NT$ 1,234,567")).toBe('"AA$ 9,999"');
    expect(valueShape("王小明")).toBe('"文文文"');
    expect(valueShape("00001234567890")).toBe('"9×14"');
    expect(valueShape(" ")).toBe("空字串");
    expect(valueShape(1234)).toBe("number");
  });

  it("指出失敗的欄位，缺少時列出同層欄位但排除可能是帳號的鍵", () => {
    const record = {
      txDate: "9/1",
      amt: 0,
      "00001234567890": {},
      otpFlag: "N",
    };
    expect(fieldFailure(record, { txDate: undefined, amount: undefined })).toBe(
      '（txDate："9/9"、amount：缺少欄位；現有欄位：txDate、amt）',
    );
    // 0 是有效金額，不算失敗。
    expect(fieldFailure(record, { amt: 0 })).toBe("");
    expect(fieldFailure([], { amt: 0 })).toBe("（回應：array）");
  });

  it("Zod 錯誤指出路徑與預期型別，不輸出實際值", () => {
    const schema = z.array(
      z.object({ status: z.literal("OK"), list: z.array(z.string()) }),
    );
    const value = [{ status: "private", items: ["secret"] }];
    const parsed = schema.safeParse(value);
    expect(parsed.success).toBe(false);
    expect(schemaFailure(parsed.error!, value)).toBe(
      '（[].status：預期 OK，實際 "AAAAAAA"、[].list：預期 array，實際 缺少欄位；現有欄位：status、items）',
    );
  });

  it("未預期錯誤只附執行環境產生的訊息", () => {
    expect(
      unexpectedErrorDetail(new TypeError("x.map is not a function")),
    ).toBe("（TypeError: x.map is not a function）");
    expect(unexpectedErrorDetail(new SyntaxError("private body"))).toBe(
      "（SyntaxError）",
    );
  });

  it("欄位名稱含驗證字樣時不會被當成需要使用者處理", () => {
    const detail = fieldFailure(
      { otpFlag: "N", verificationId: "1" },
      {
        list: false,
      },
    );
    expect(syncFailureInput(new Error(`格式已變更。${detail}`))).toMatchObject({
      status: "failed",
      errorMessage: "格式已變更。（list：缺少欄位）",
    });
  });
});
