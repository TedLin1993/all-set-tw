import type { z } from "zod";

// 使用者會轉貼同步訊息回報，格式錯誤須指出是哪個欄位、實際收到什麼。
// 一律只描述欄位名稱、型別與字元形狀，不輸出任何實際值。

const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/;
// 帶長數字的鍵可能是帳號；含驗證字樣的名稱會讓 isUserActionError 誤判為需要使用者處理。
const UNSAFE_FIELD_NAME = /\d{4}|otp|verification/i;
const MAX_FIELDS = 3;
const MAX_SIBLING_FIELDS = 12;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 欄位名稱可否寫入錯誤訊息；排除可能是帳號或含驗證字樣的名稱。 */
export function isSafeFieldName(name: string) {
  return FIELD_NAME.test(name) && !UNSAFE_FIELD_NAME.test(name);
}

/** 值的型別；字串另附去識別的字元形狀（數字為 9、英文為 A、中文為文），例如 `"9999/99/99"`。 */
export function valueShape(value: unknown): string {
  if (value === undefined) return "缺少欄位";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value !== "string") return typeof value;
  if (!value.trim()) return "空字串";
  const shape = value
    .slice(0, 200)
    // 千分位數字只保留「有千分位」，不透露金額位數。
    .replace(/\d{1,3}(?:,\d{3})+/g, "9,999")
    .replace(/\d/g, "9")
    .replace(/[A-Za-z]/g, "A")
    .replace(/\p{Script=Han}/gu, "文")
    .replace(/[^\x20-\x7e文年月日]/gu, "?")
    .replace(/(.)\1{8,}/gu, (run, char: string) => `${char}×${run.length}`);
  return `"${shape.slice(0, 24)}${shape.length > 24 ? "…" : ""}"`;
}

function siblingFields(record: Record<string, unknown>) {
  const names = Object.keys(record).filter(isSafeFieldName);
  return names.length
    ? `；現有欄位：${names.slice(0, MAX_SIBLING_FIELDS).join("、")}${names.length > MAX_SIBLING_FIELDS ? "…" : ""}`
    : "";
}

/**
 * 說明 `record` 中哪些欄位無法辨識。`parsed` 以欄位名稱對應解析結果，
 * `undefined`、`null`、空字串與 `false` 視為失敗；`record` 不是物件時直接說明其型別。
 * 缺少欄位時列出同層的欄位名稱，方便判斷是否改名。全部正常時回傳空字串。
 */
export function fieldFailure(
  record: unknown,
  parsed: Record<string, unknown> = {},
): string {
  if (!isRecord(record)) return `（回應：${valueShape(record)}）`;
  const failed = Object.keys(parsed).filter((name) => {
    const value = parsed[name];
    return value == null || value === "" || value === false;
  });
  if (!failed.length) return "";
  const fields = failed
    .map((name) => `${name}：${valueShape(record[name])}`)
    .join("、");
  return `（${fields}${failed.some((name) => record[name] === undefined) ? siblingFields(record) : ""}）`;
}

/** 說明 Zod 驗證失敗的欄位路徑、預期型別與實際形狀。 */
export function schemaFailure(error: z.ZodError, value: unknown): string {
  const details = new Map<string, string>();
  let siblings = "";
  for (const issue of error.issues) {
    let parent: unknown;
    let received = value;
    for (const key of issue.path) {
      parent = received;
      received =
        typeof received === "object" &&
        received !== null &&
        Object.hasOwn(received, key)
          ? (received as Record<PropertyKey, unknown>)[key]
          : undefined;
    }
    const path =
      issue.path.reduce<string>((result, key) => {
        if (typeof key === "number") return `${result}[]`;
        const name =
          typeof key === "string" && isSafeFieldName(key) ? key : "*";
        return result ? `${result}.${name}` : name;
      }, "") || "回應";
    if (details.has(path)) continue;
    if (details.size === MAX_FIELDS) break;
    const expected =
      issue.code === "invalid_type"
        ? `預期 ${issue.expected}，實際 `
        : issue.code === "invalid_value"
          ? `預期 ${issue.values.map(String).join("|")}，實際 `
          : "";
    details.set(path, `${path}：${expected}${valueShape(received)}`);
    if (received === undefined && !siblings && isRecord(parent))
      siblings = siblingFields(parent);
  }
  return `（${[...details.values()].join("、")}${siblings}）`;
}

/** 表格缺少的欄位標題；`columns` 以標題對應欄位位置，找不到時為負數。 */
export function missingColumns(columns: Record<string, number>): string {
  const missing = Object.keys(columns).filter((name) => columns[name]! < 0);
  return missing.length ? `（缺少欄位：${missing.join("、")}）` : "";
}

/**
 * 未預期的程式錯誤。執行環境產生的 TypeError 等訊息只含欄位名稱，可協助定位；
 * 其他錯誤的訊息可能夾帶回應內容，只回傳錯誤類型。
 */
export function unexpectedErrorDetail(error: unknown): string {
  if (!(error instanceof Error)) return "（未知錯誤）";
  const detail =
    error instanceof TypeError ||
    error instanceof RangeError ||
    error instanceof ReferenceError
      ? `${error.name}: ${error.message.replace(/https?:\/\/\S+/gi, "[url]").slice(0, 120)}`
      : error.name;
  return `（${detail}）`;
}
