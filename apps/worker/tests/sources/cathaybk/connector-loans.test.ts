import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import type { Page } from "@cloudflare/puppeteer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scrapeLoans } from "../../../src/sources/cathaybk/connector";

const overviewUrl =
  "https://www.cathaybk.com.tw/OnlineBanking/LoanInq/L0101_LoanInq";
const readFixture = (name: string) =>
  readFileSync(new URL(`../../fixtures/${name}`, import.meta.url), "utf8");
const tableHtml = readFixture("cathay-loan-overview-table.html");
const emptyHtml = readFixture("cathay-loan-overview-empty.html");

function fakePage(document: Document) {
  return {
    goto: vi.fn().mockResolvedValue(undefined),
    url: vi.fn(() => overviewUrl),
    waitForFunction: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn(async (callback: (root: Document) => unknown) =>
      callback(document),
    ),
  } as unknown as Page;
}

afterEach(() => vi.restoreAllMocks());

describe("Cathay loan scraping completeness", () => {
  it("returns visible parseable loans without marking an unreconciled overview complete", async () => {
    const dom = new JSDOM(tableHtml, { url: overviewUrl });
    dom.window.document.querySelector("tbody > tr")?.remove();
    const page = fakePage(dom.window.document);
    vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await scrapeLoans(page);

    expect(result.loanOverviewComplete).toBe(false);
    expect(result.bankAccounts).toHaveLength(4);
    expect(result.bankBalanceSnapshots).toHaveLength(4);
    expect(
      result.bankAccounts.map((account) => account.sourceId),
    ).not.toContain("loan:cathaybk:0000000000000001");
  });

  it("treats the official empty state as complete without a displayed total", async () => {
    const dom = new JSDOM(emptyHtml, { url: overviewUrl });
    const page = fakePage(dom.window.document);
    vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await scrapeLoans(page);

    expect(result.loanOverviewComplete).toBe(true);
    expect(result.bankAccounts).toEqual([]);
    expect(result.bankBalanceSnapshots).toEqual([]);
  });
});
