import { afterEach, describe, expect, it, vi } from "vitest";
import { EInvoiceClient } from "../../../src/sources/einvoice/api";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("EInvoiceClient request timeout", () => {
  it("passes an abort signal to fetch so a stalled API cannot hang a sync", async () => {
    // Reject at once; only the presence of the abort signal is under test.
    const fetchMock = vi.fn(
      (_url: string, _init?: RequestInit) =>
        Promise.reject(new Error("stalled")) as Promise<Response>,
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new EInvoiceClient({ host: "https://einvoice.test/" });
    await expect(client.post("Invoice/ChkCarrierInv", {})).rejects.toThrow();

    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});
