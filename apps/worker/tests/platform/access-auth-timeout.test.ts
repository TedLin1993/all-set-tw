import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyAccessIdentity } from "../../src/platform/access-auth";

function base64Url(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Cloudflare Access JWKS fetch", () => {
  it("is given an abort signal so a stalled certs endpoint cannot hang auth", async () => {
    // Reject at once; only the presence of the abort signal is under test.
    const fetchMock = vi.fn(
      (_url: string, _init?: RequestInit) =>
        Promise.reject(new Error("stalled")) as Promise<Response>,
    );
    vi.stubGlobal("fetch", fetchMock);

    const token = [
      base64Url({ alg: "RS256", kid: "timeout-test-kid" }),
      base64Url({ iss: "https://timeout-test.cloudflareaccess.com" }),
      "c2ln",
    ].join(".");
    const request = new Request("https://app.example/api", {
      headers: { "Cf-Access-Jwt-Assertion": token },
    });

    const result = await verifyAccessIdentity(request, {
      TEAM_DOMAIN: "https://timeout-test.cloudflareaccess.com",
    });

    expect(result.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});
