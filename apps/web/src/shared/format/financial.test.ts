import { expect, it } from "vitest";
import { formatCompactTwd } from "./financial";

it("四捨五入後才選擇萬或億", () => {
  expect(formatCompactTwd(99_994_999)).toBe("9999萬");
  expect(formatCompactTwd(99_995_000)).toBe("1.0億");
  expect(formatCompactTwd(-99_996_000)).toBe("-1.0億");
  expect(formatCompactTwd(100_000_000)).toBe("1.0億");
  expect(formatCompactTwd(9_999)).toBe("9,999");
  expect(formatCompactTwd(9_999.6)).toBe("1萬");
});
