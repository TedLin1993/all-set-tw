import { expect, it } from "vitest";
import { bankNoticePages, connectorList } from "@taiwan-fin-hub/shared";

it("所有直接同步存款的銀行都提供官方公告連結", () => {
  for (const { id, capabilities } of connectorList) {
    const url = bankNoticePages[id];
    if (id !== "tdcc" && capabilities.some((c) => c === "bank_account"))
      expect(url, id).toMatch(/^https:\/\//);
    else expect(url, id).toBeUndefined();
  }
});
