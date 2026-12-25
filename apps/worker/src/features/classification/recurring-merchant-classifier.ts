/**
 * Builds the Workers AI request that decides whether a merchant's regular
 * charge is a recurring expense and gives it a readable name. Pure: no D1,
 * bindings or Env.
 */

export const AI_RECURRING_MERCHANT_MODEL = "@cf/google/gemma-4-26b-a4b-it";
/** Same limit as a name the user types for a recurring expense. */
const MAX_NAME_LENGTH = 80;

const INSTRUCTIONS = `你會收到一筆台灣信用卡或銀行帳單的交易摘要。摘要可能把商家名稱、代碼、城市黏在一起或截斷。
輸出 JSON：
- recurring：這類扣款是否通常為每期自動續扣或固定要繳的支出，包括訂閱服務（影音、軟體、雲端空間、主機、健身房與各類會員）、電信與網路費、水電瓦斯費、保險費、房租與管理費、學費與定期捐款。商店與電商購物、餐飲、交通、訂票、金流平台、個人姓名與帳號都是 false。摘要只有公司名稱、看不出是哪項服務，而該公司也販售商品或單次服務時，一律為 false。
- name：給使用者看的簡短服務名稱，去掉代碼、城市與公司字樣。只寫摘要能確認的內容，不猜方案等級；無法辨識時沿用原文。`;

const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    recurring: { type: "boolean" },
    name: { type: "string" },
  },
  required: ["recurring", "name"],
  additionalProperties: false,
};

export type AiRecurringMerchantAnswer = {
  recurring: boolean;
  /** Null keeps the original transaction description. */
  name: string | null;
};

export function buildRecurringMerchantRequest(merchant: string) {
  return {
    messages: [
      { role: "system", content: INSTRUCTIONS },
      { role: "user", content: merchant },
    ],
    chat_template_kwargs: { enable_thinking: false },
    temperature: 0,
    max_completion_tokens: 80,
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "recurring_merchant",
        schema: RESPONSE_SCHEMA,
        strict: true,
      },
    },
  };
}

export function readRecurringMerchantAnswer(
  response: unknown,
): AiRecurringMerchantAnswer {
  const content = (
    response as { choices?: { message?: { content?: unknown } }[] }
  )?.choices?.[0]?.message?.content;
  const answer = (
    typeof content === "string" ? JSON.parse(content) : content
  ) as { recurring?: unknown; name?: unknown } | null | undefined;
  if (typeof answer?.recurring !== "boolean")
    throw new Error("Recurring merchant response has no answer.");
  const name =
    typeof answer.name === "string"
      ? answer.name.replace(/\s+/g, " ").trim()
      : "";
  return {
    recurring: answer.recurring,
    name: name && name.length <= MAX_NAME_LENGTH ? name : null,
  };
}
