import { afterEach, describe, expect, it, vi } from "vitest";

const puppeteerMock = vi.hoisted(() => ({
  connect: vi.fn(),
  launch: vi.fn(),
  sessions: vi.fn(),
}));

vi.mock("@cloudflare/puppeteer", () => ({ default: puppeteerMock }));

import { completeCathayTrustedDeviceSetup } from "../../../src/sources/cathaybk/connector";

afterEach(() => vi.unstubAllGlobals());

describe("Cathay trusted device state", () => {
  it("detects an HttpOnly device cookie that document.cookie cannot see", async () => {
    const page = {
      click: vi.fn(),
      cookies: vi.fn().mockResolvedValue([
        {
          name: "CUB.eBank.DeviceId",
          value: "device-1",
          domain: ".cathaybk.com.tw",
          httpOnly: true,
        },
      ]),
      evaluate: vi.fn().mockResolvedValueOnce(false).mockResolvedValue({
        hasNext: false,
        hasNameInput: false,
        hasConfirm: false,
        success: false,
      }),
      type: vi.fn(),
      waitForFunction: vi.fn().mockRejectedValue(new Error("timeout")),
    };

    await expect(completeCathayTrustedDeviceSetup(page)).resolves.toBe(true);
    expect(page.click).not.toHaveBeenCalled();
  });
});
